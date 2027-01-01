import { createHash } from 'node:crypto'
import { createLogin } from './bootstrap-login.mjs'
import { readdir, readFile } from 'node:fs/promises'
import postgres from 'postgres'
import { databaseTls, db, digest, envelope, findChain, findToken, loadConfig, signerDatabaseUrl } from './config.mjs'

const name = 'mpc_payments'
const role = 'mpc_payments_runtime'
const signerRole = 'mpc_payments_signer'
const lockId = 413926781
const directory = new URL('../db/', import.meta.url)
const required = key => {
  if (!process.env[key]) throw Error('Missing ' + key)
  return process.env[key]
}

function rolloutMethods(config) {
  return config.services.flatMap(service=>service.methods.map(method=>({
    integration_id:service.id,chain_id:method.chainId,token_address:method.token,
  })))
}

async function requireOutstandingProfiles(tx, config) {
  const published=await tx`select c.chain_id,c.version,c.permit2_address,c.relayer_address,
    exists(select 1 from payments p where p.chain_id=c.chain_id and p.profile_version=c.version) as used
    from chain_profiles c`
  for(const snapshot of published) {
    const profile=findChain(config,snapshot.chain_id,snapshot.version)
    if(!profile&&!snapshot.used)continue
    if(!profile||profile.permit2!==snapshot.permit2_address||
      (snapshot.relayer_address&&profile.relayer!==snapshot.relayer_address)) {
      throw Error('outstanding_payments_profile_missing')
    }
  }
  // Order creation locks the same method row. Keep validated pauses locked
  // until profile checks and the migration transaction finish.
  const methods=await tx`select integration_id,chain_id,token_address from integration_payment_methods
    order by integration_id,chain_id,token_address for update`
  const pauses=await tx`select integration_id,chain_id,token_address from payment_method_pauses
    order by integration_id,chain_id,token_address for share`
  const methodKey=method=>JSON.stringify([method.integration_id,Number(method.chain_id),method.token_address])
  const rolloutPauses=await tx`select integration_id,chain_id,token_address from payment_method_rollout_pauses
    order by integration_id,chain_id,token_address for share`
  const paused=new Set([...pauses,...rolloutPauses].map(methodKey))
  const configuredProfiles=await tx`select c.chain_id,c.version,c.relayer_address
    from payments_admin.configured_profiles active
    join chain_profiles c on c.chain_id=active.chain_id and c.version=active.version`
  const currentProfiles=configuredProfiles.length?configuredProfiles:await tx`select distinct on (p.chain_id)
      p.chain_id,c.version,c.relayer_address
    from payments p join chain_profiles c on c.chain_id=p.chain_id and c.version=p.profile_version
    order by p.chain_id,c.version desc`
  const changing=new Map(currentProfiles.flatMap(current=>{
    const proposed=findChain(config,current.chain_id)
    if(!proposed||proposed.version===current.version)return []
    return [[proposed.chainId,current.relayer_address&&proposed.relayer!==current.relayer_address
      ?'relayer_rotation_requires_payment_method_pause':'chain_profile_rollout_requires_payment_method_pause']]
  }))
  const configured=await tx`select integration_id,chain_id,token_address from payments_admin.configured_methods`
  const configuredKeys=new Set(configured.map(methodKey))
  const bootstrapHeld=configuredProfiles.length?new Set():new Set((await tx`select integration_id,chain_id,token_address
    from payment_method_deploy_pauses for share`).map(methodKey))
  const publishedMethodKeys=new Set(methods.map(methodKey))
  for(const method of rolloutMethods(config)) {
    const key=methodKey(method)
    if(!publishedMethodKeys.has(key)&&changing.has(method.chain_id)) {
      throw Error('chain_profile_rollout_requires_existing_payment_methods')
    }
    if(currentProfiles.length&&!configuredKeys.has(key))await tx`insert into payment_method_rollout_pauses
      values(${method.integration_id},${method.chain_id},${method.token_address}) on conflict do nothing`
  }
  for(const method of methods) {
    const key=methodKey(method)
    if((configuredProfiles.length&&!configuredKeys.has(key))||paused.has(key)||bootstrapHeld.has(key))continue
    const rolloutError=changing.get(Number(method.chain_id))
    if(rolloutError)throw Error(rolloutError)
    const service=config.services.find(integration=>integration.id===method.integration_id)
    if(!service?.methods.some(active=>active.chainId===Number(method.chain_id)&&active.token===method.token_address)) {
      throw Error('payment_method_removal_requires_pause')
    }
  }
  const publishedTokens=await tx`select p.chain_id,p.version,p.token_address,t.decimals,p.symbol,
    exists(select 1 from payments orders where orders.chain_id=p.chain_id and orders.profile_version=p.version
      and orders.token_address=p.token_address) as used from chain_profile_tokens p
    join chain_tokens t on t.chain_id=p.chain_id and t.address=p.token_address`
  for(const snapshot of publishedTokens) {
    const profile=findChain(config,snapshot.chain_id,snapshot.version)
    if(!profile)continue
    const token=findToken(profile,snapshot.token_address)
    if(!token&&!snapshot.used)continue
    if(!token||token.decimals!==snapshot.decimals||(snapshot.symbol!==null&&snapshot.symbol!==token.symbol)) {
      throw Error('outstanding_payments_profile_missing')
    }
    if(snapshot.symbol===null)await tx`update chain_profile_tokens set symbol=${token.symbol}
      where chain_id=${snapshot.chain_id} and version=${snapshot.version} and token_address=${snapshot.token_address} and symbol is null`
  }
  const chainTokens=await tx`select chain_id,address,decimals from chain_tokens`
  const decimals=new Map(chainTokens.map(token=>[JSON.stringify([Number(token.chain_id),token.address]),token.decimals]))
  for(const profile of config.chains) {
    for(const token of profile.tokens) {
      const key=JSON.stringify([profile.chainId,token.address])
      const prior=decimals.get(key)
      if(prior!==undefined&&prior!==token.decimals)throw Error('token_decimals_conflict')
      decimals.set(key,token.decimals)
    }
  }
  const outstanding=await tx`select distinct p.chain_id,p.profile_version,p.token_address,p.integration_id,
      c.permit2_address,a.relayer_address,q.spender permit_spender,p.status,t.decimals
    from payments p join chain_profiles c on c.chain_id=p.chain_id and c.version=p.profile_version
    join chain_tokens t on t.chain_id=p.chain_id and t.address=p.token_address
    left join payment_attempts a on a.payment_id=p.id and a.status not in ('confirmed','failed')
    left join permit_requests q on q.payment_id=p.id and p.status in ('open','processing')
      and q.deadline>extract(epoch from now())
    where p.status in ('processing','confirmed') or (p.status='open' and p.expires_at>now())`
  for(const row of outstanding) {
    const profile=findChain(config,row.chain_id,row.profile_version)
    const token=findToken(profile,row.token_address)
    const integration=config.services.find(service=>service.id===row.integration_id)
    if(row.status!=='confirmed'&&profile&&profile.relayer!==findChain(config,row.chain_id).relayer) {
      throw Error('relayer_rotation_requires_drained_payments')
    }
    if(!profile||profile.permit2!==row.permit2_address||!token||token.decimals!==Number(row.decimals)||
      !integration||(row.relayer_address&&profile.relayer!==row.relayer_address)||
      (row.permit_spender&&profile.relayer!==row.permit_spender)||
      (row.status!=='confirmed'&&!integration.methods.some(method=>method.chainId===profile.chainId&&method.token===row.token_address))) {
      throw Error('outstanding_payments_profile_missing')
    }
  }
  for(const method of [...configured,...rolloutMethods(config)])await tx`insert into payment_method_deploy_pauses
    values(${method.integration_id},${method.chain_id},${method.token_address}) on conflict do nothing`
}

async function promoteRollout(tx, config, fingerprint) {
  const [staged]=await tx`select fingerprint from payments_admin.staged_rollout where singleton for update`
  if(staged?.fingerprint!==fingerprint)throw Error('payments_rollout_not_staged')
  const proposedProfiles=[...new Set(config.chains.map(profile=>profile.chainId))].map(chainId=>({
    chain_id:chainId,version:findChain(config,chainId).version,
  }))
  for(const profile of proposedProfiles) {
    const [seeded]=await tx`select 1 from chain_profiles where chain_id=${profile.chain_id} and version=${profile.version}`
    if(!seeded)throw Error('payments_rollout_profile_not_seeded')
  }
  const proposedMethods=rolloutMethods(config)
  for(const method of proposedMethods) {
    const [seeded]=await tx`select 1 from integration_payment_methods where integration_id=${method.integration_id}
      and chain_id=${method.chain_id} and token_address=${method.token_address}`
    if(!seeded)throw Error('payments_rollout_method_not_seeded')
  }
  await tx`delete from payment_method_deploy_pauses`
  await tx`delete from payments_admin.configured_methods`
  if(proposedMethods.length)await tx`insert into payments_admin.configured_methods ${tx(proposedMethods)}`
  await tx`delete from payments_admin.configured_profiles`
  await tx`insert into payments_admin.configured_profiles ${tx(proposedProfiles)}`
  await tx`delete from payments_admin.staged_rollout where singleton`
}

async function requireExistingEncryptionKey(tx,key) {
  const box=envelope(key)
  const fingerprint=digest(key.toLowerCase())
  await tx`create table if not exists payments_admin.encryption_key_state (
    singleton boolean primary key check(singleton), fingerprint text not null
  )`
  const [stored]=await tx`select fingerprint from payments_admin.encryption_key_state where singleton`
  if(stored&&stored.fingerprint!==fingerprint) throw Error('payments_encryption_key_change_requires_rotation')
  if(!stored) {
    const outstanding=await tx`select signature_box as encrypted_payload from payment_attempts where signature_box is not null
      union all select raw_box from transaction_candidates where raw_box is not null
      union all select session_token_box from checkout_sessions where session_token_box is not null`
    for(const {encrypted_payload} of outstanding) {
      try { box.open(encrypted_payload) }
      catch { throw Error('payments_encryption_key_change_requires_rotation') }
    }
    await tx`insert into payments_admin.encryption_key_state values(true,${fingerprint})`
  }
}

async function migrate() {
  const runtimeUrl = new URL(required('DATABASE_URL'))
  const host = required('PAYMENTS_DB_HOST')
  if (!['postgres:', 'postgresql:'].includes(runtimeUrl.protocol) ||
      runtimeUrl.hostname !== host || (runtimeUrl.port || '5432') !== '5432' ||
      runtimeUrl.pathname !== '/' + name || runtimeUrl.username !== role ||
      decodeURIComponent(runtimeUrl.password).length < 32 || !['verify-full', 'verify-ca', 'require'].includes(runtimeUrl.searchParams.get('sslmode')) ||
      [...runtimeUrl.searchParams.keys()].length !== 1 || runtimeUrl.hash) {
    throw Error('Invalid Payments runtime DSN')
  }
  const signerUrl = signerDatabaseUrl(runtimeUrl,required('PAYMENTS_SIGNER_DATABASE_PASSWORD'))
  const tls=databaseTls(host)
  const connect = database => postgres({
    host, port: 5432, database, username: required('PAYMENTS_DB_ADMIN_USER'),
    password: required('PAYMENTS_DB_ADMIN_PASSWORD'),
    ssl:tls,
    max: 1, connect_timeout: 10,
  })
  const rolloutId=process.env.PAYMENTS_ROLLOUT_ID??'local'
  if(!/^[a-z0-9-]{1,100}$/i.test(rolloutId))throw Error('invalid_payments_rollout_id')
  const admin = connect('postgres')
  const connectionLost=error=>error?.severity==='FATAL'||error?.severity==='PANIC'||
    (typeof error?.code==='string'&&(error.code.startsWith('CONNECTION_')||/^E[A-Z]+$/.test(error.code)))
  try {
    const connection = await admin.reserve()
    let lost=false,locked=false
    try {
      await connection`select pg_advisory_lock(${lockId})`
      locked=true
      const roles = connect('postgres')
      try {
        await roles.begin(async tx => {
          for(const [login,dsn] of [[role,runtimeUrl],[signerRole,new URL(signerUrl)]]) {
            const [existing] = await tx`select rolcanlogin, rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls, rolinherit
              from pg_roles where rolname = ${login}`
            if (existing) {
              if (!existing.rolcanlogin || existing.rolsuper || existing.rolcreaterole || existing.rolcreatedb ||
                  existing.rolreplication || existing.rolbypassrls || existing.rolinherit) {
                throw Error('Unexpected Payments login role privileges')
              }
            } else {
              await createLogin(tx,login,decodeURIComponent(dsn.password))
            }
            const [membership] = await tx`select exists (
              select 1 from pg_auth_members m join pg_roles r on r.oid = m.member where r.rolname = ${login}
            ) as present`
            if (membership.present) throw Error('Unexpected Payments login role memberships')
          }
        })
      } finally {
        await roles.end()
      }
      const [database] = await connection`select pg_get_userbyid(datdba) = current_user as owned
        from pg_database where datname = ${name}`
      if (database && !database.owned) throw Error('Unexpected Payments database owner')
      if (!database) await connection`create database mpc_payments template template0`
      await connection`revoke all on database mpc_payments from public`
      await connection`grant connect on database mpc_payments to mpc_payments_runtime, mpc_payments_signer`

      for(const dsn of [runtimeUrl,new URL(signerUrl)]) {
        const verify=postgres({
          host,port:5432,database:name,username:dsn.username,password:decodeURIComponent(dsn.password),
          ssl:tls,max:1,connect_timeout:10,
        })
        try {
          const [identity]=await verify`select current_user as username`
          if(identity.username!==dsn.username)throw Error('payments_login_identity_mismatch')
        } finally {
          await verify.end()
        }
      }

      const databaseSql = connect(name)
      try {
        await databaseSql.begin(async tx => {
          await tx`revoke all on schema public from public`
          await tx`create schema if not exists payments_admin`
          await tx`create table if not exists payments_admin.migrations (name text primary key, checksum text not null)`
          for (const file of (await readdir(directory)).filter(n => /^\d+-.+\.sql$/.test(n)).sort()) {
            const source = await readFile(new URL(file, directory), 'utf8')
            const checksum = createHash('sha256').update(source).digest('hex')
            const [applied] = await tx`select checksum from payments_admin.migrations where name = ${file}`
            if (applied && applied.checksum !== checksum) throw Error('Applied migration changed: ' + file)
            if (applied) continue
            const body = source.match(/^\s*BEGIN;([\s\S]*)COMMIT;\s*$/i)?.[1]
            if (!body) throw Error('Migration must have BEGIN and COMMIT: ' + file)
            await tx.unsafe(body).simple()
            await tx`insert into payments_admin.migrations (name, checksum) values (${file}, ${checksum})`
          }
          const promoting=process.argv.includes('--promote')
          if(promoting&&!process.env.PAYMENTS_CONFIG_JSON)throw Error('payments_rollout_config_missing')
          if(process.env.PAYMENTS_CONFIG_JSON) {
            const config=loadConfig()
            const fingerprint=digest(JSON.stringify([rolloutId,process.env.PAYMENTS_CONFIG_JSON]))
            if(promoting)await promoteRollout(tx,config,fingerprint)
            else {
              await requireOutstandingProfiles(tx,config)
              await tx`insert into payments_admin.staged_rollout (singleton,fingerprint) values (true,${fingerprint})
                on conflict (singleton) do update set fingerprint=excluded.fingerprint`
            }
          }
          if(process.env.PAYMENTS_ENCRYPTION_KEY) await requireExistingEncryptionKey(tx,process.env.PAYMENTS_ENCRYPTION_KEY)
          const [ownedObjects]=await tx`select exists (
            select 1 from pg_class c join pg_namespace n on n.oid=c.relnamespace
            where n.nspname in ('public','payments_admin') and pg_get_userbyid(c.relowner) in ('mpc_payments_runtime','mpc_payments_signer')
            union all select 1 from pg_namespace n where n.nspname in ('public','payments_admin')
              and pg_get_userbyid(n.nspowner) in ('mpc_payments_runtime','mpc_payments_signer')
          ) present`
          if(ownedObjects.present)throw Error('payments_login_has_ownership')
          await tx`revoke all privileges on schema public,payments_admin from public,mpc_payments_runtime,mpc_payments_signer`
          await tx`revoke all privileges on all tables in schema public,payments_admin from public,mpc_payments_runtime,mpc_payments_signer`
          await tx`revoke all privileges on all sequences in schema public,payments_admin from public,mpc_payments_runtime,mpc_payments_signer`
          await tx`grant usage on schema public to mpc_payments_runtime`
          await tx`grant select, insert, update on all tables in schema public to mpc_payments_runtime`
          await tx`revoke insert, update on integration_return_origins, direct_gas_reservations, payments_signing_pauses, payment_method_pauses, payment_method_rollout_pauses, payment_method_deploy_pauses, active_payment_profiles, active_payment_methods, refund_reconciliation_blocks from mpc_payments_runtime`
          await tx`grant usage on schema public to mpc_payments_signer`
          await tx`grant select on payments, payment_attempts, permit_requests, direct_gas_reservations, payments_signing_pauses to mpc_payments_signer`
          await tx`grant insert on direct_gas_reservations to mpc_payments_signer`
          await tx`grant usage on all sequences in schema public to mpc_payments_runtime`
          const [unexpected]=await tx`select exists (
            select 1 from pg_class c join pg_namespace n on n.oid=c.relnamespace
              cross join (values ('mpc_payments_runtime'),('mpc_payments_signer')) as r(login)
            where n.nspname='public' and c.relkind in ('r','p') and (
              has_table_privilege(r.login,c.oid,'DELETE,TRUNCATE,TRIGGER')
              or has_any_column_privilege(r.login,c.oid,'REFERENCES')
              or (r.login='mpc_payments_signer' and (
                (c.relname<>'direct_gas_reservations' and has_any_column_privilege(r.login,c.oid,'INSERT'))
                or has_any_column_privilege(r.login,c.oid,'UPDATE')
                or (c.relname not in ('payments','payment_attempts','permit_requests','direct_gas_reservations','payments_signing_pauses')
                  and has_any_column_privilege(r.login,c.oid,'SELECT'))
              ))
              or (c.relname in ('integration_return_origins','payments_signing_pauses','payment_method_pauses','payment_method_rollout_pauses','payment_method_deploy_pauses')
                and has_any_column_privilege(r.login,c.oid,'INSERT,UPDATE'))
              or (c.relname='direct_gas_reservations' and
                (has_any_column_privilege(r.login,c.oid,'UPDATE') or
                  (r.login='mpc_payments_runtime' and has_any_column_privilege(r.login,c.oid,'INSERT'))))
            )
          ) present`
          if(unexpected.present)throw Error('payments_login_has_unexpected_privileges')
        })
      } finally {
        await databaseSql.end()
      }
      const runtime = db(runtimeUrl.toString())
      try {
        await runtime`select chain_id from chains limit 1`
      } finally {
        await runtime.end()
      }
      const signer = db(signerUrl)
      try {
        await signer`select max_cost from direct_gas_reservations limit 1`
      } finally {
        await signer.end()
      }
    } catch (error) {
      lost=connectionLost(error)
      throw error
    } finally {
      if(locked&&!lost) {
        try { await connection`select pg_advisory_unlock(${lockId})` }
        catch(error) { lost=connectionLost(error) }
      }
      if(!lost)connection.release()
    }
  } finally {
    await admin.end({timeout:5})
  }
}

try {
  await migrate()
  console.log('Payments database ready')
} catch (error) {
  const safeReasons=['outstanding_payments_profile_missing','token_decimals_conflict','relayer_rotation_requires_payment_method_pause','relayer_rotation_requires_drained_payments','payment_method_removal_requires_pause','chain_profile_rollout_requires_payment_method_pause','chain_profile_rollout_requires_existing_payment_methods','payments_encryption_key_change_requires_rotation','payments_verifier_logging_enabled','payments_login_identity_mismatch','payments_login_has_ownership','payments_login_has_unexpected_privileges','payments_rollout_config_missing','payments_rollout_not_staged','payments_rollout_profile_not_seeded','payments_rollout_method_not_seeded']
  console.error('Payments database migration failed', {code: safeReasons.includes(error.message)?error.message:error.code ?? error.name})
  process.exitCode = 1
}
