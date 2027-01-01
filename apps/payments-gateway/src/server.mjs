import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import Fastify from 'fastify'
import rateLimit from '@fastify/rate-limit'
import { z } from 'zod'
import { address, amount, chainId, digest, equalSecret, findChain, findToken, hash, hasRefundConflict, integrationCredentials, settlementHasCapacity } from '@mpc/payments-core/config'
import { checkSignature, permitMessage, refundData, tokenAbi } from '@mpc/payments-core/evm'
import { refundChallenge } from '@mpc/payments-core/refund-challenge'
import { encodeFunctionData, verifyMessage } from 'viem'

const id = z.uuid()
const signature = z.string().regex(/^0x[\da-f]{130}$/i)
function requireState(ok, statusCode, code) { if (!ok) throw Object.assign(Error(code), { statusCode, code }) }
const merchantText=max=>z.string().min(1).max(max).refine(value=>!value.includes('\0'))
const bearer = req => req.headers.authorization?.match(/^Bearer (\S+)$/)?.[1] ?? ''
const fields = z.object({
  order_id:merchantText(128), description:merchantText(160),
  chain_id:chainId, token_address:address, recipient_address:address, amount,
}).strict()
const refundFields = z.object({ amount, reason:merchantText(160) }).strict()
const deadlineEpoch = expires => Math.floor(new Date(expires).getTime() / 1000)
const nowEpoch = () => Math.floor(Date.now()/1000)

export async function buildGateway({ sql, config, box, sessionKey, edgeHost, edgeProof }) {
  if (!sessionKey || sessionKey.length < 32) throw Error('PAYMENTS_SESSION_KEY must be at least 32 characters')
  const app = Fastify({bodyLimit:8192,logger:false})
  await app.register(rateLimit,{global:false})
  const checkoutIngress=app.rateLimit({
    max:600,timeWindow:'1 minute',
    keyGenerator:req=>req.checkoutViewer??req.ip,
  })
  const checkoutEdgeBudget=app.createRateLimit({max:6000,timeWindow:'1 minute'})
  app.decorateRequest('checkoutViewer',null)
  const refundMutation=app.createRateLimit({
    max:45,timeWindow:'1 minute',keyGenerator:req=>req.refundAccess.session.id,
  })
  app.decorateRequest('refundAccess',null)
  const refundRoute={
    preValidation:async req=>{req.refundAccess=await access(req,'refund')},
    preHandler:async (req,reply)=>{
      const limit=await refundMutation(req)
      if(limit.isExceeded) {
        reply.header('Retry-After',limit.ttlInSeconds)
        requireState(false,429,'refund_request_limit')
      }
    },
  }
  const widgetOrigin = new URL(config.widgetOrigin).origin
  app.addHook('onRequest', async (req,reply) => {
    reply.header('Cache-Control','no-store').header('X-Content-Type-Options','nosniff')
    const route = req.routeOptions.url ?? ''
    const isCheckout=route.startsWith('/v1/checkout-sessions/')||route.startsWith('/v1/refund-checkout-sessions/')
    const atEdge=edgeHost&&req.hostname?.toLowerCase().replace(/\.$/,'')===edgeHost
    if (atEdge && req.method !== 'OPTIONS' && !isCheckout) {
      return reply.code(404).send()
    }
    if (req.headers.origin === widgetOrigin) {
      reply.header('Access-Control-Allow-Origin',widgetOrigin).header('Vary','Origin')
      reply.header('Access-Control-Allow-Headers','authorization, content-type, idempotency-key')
      reply.header('Access-Control-Allow-Methods','GET, POST, OPTIONS')
    }
    if(isCheckout) {
      if(atEdge&&edgeProof) {
        const viewer=req.headers['x-payments-client-ip']
        const proof=req.headers['x-payments-origin-proof']
        requireState(typeof proof==='string'&&equalSecret(proof,edgeProof)&&typeof viewer==='string'&&isIP(viewer),404,'session_route_not_found')
        req.checkoutViewer=viewer
      }
      await checkoutIngress(req,reply)
      if(req.checkoutViewer) {
        const limit=await checkoutEdgeBudget(req)
        if(limit.isExceeded) {
          reply.header('Retry-After',limit.ttlInSeconds)
          requireState(false,429,'checkout_ingress_limit')
        }
      }
    }
  })
  app.options('/*', async (_req,reply) => reply.code(204).send())
  app.setErrorHandler((error,req,reply) => {
    const invalid = error instanceof z.ZodError
    const status = invalid ? 400 : error.code === '23505' ? 409 : error.statusCode ?? 500
    const code = invalid ? 'invalid_request' : status >= 500 ? 'temporarily_unavailable' : error.code ?? 'request_rejected'
    if (status >= 500) console.error(JSON.stringify({stage:'gateway',request_id:req.id,status}))
    return reply.code(status).type('application/problem+json').send({type:'about:blank',title:code,status,code})
  })
  function service(req,scope) {
    const token=bearer(req)
    for(const integration of config.services) {
      const credential=integrationCredentials(integration).find(item=>equalSecret(token,item.apiKey))
      if(credential) {
        requireState(credential.scopes.includes(scope),403,'payments_scope_required')
        return {...integration,scopes:credential.scopes}
      }
    }
    requireState(false,401,'unauthorized')
  }
  async function owned(tx, serviceId, paymentId, lock=false) {
    id.parse(paymentId)
    const [p] = await tx`select * from payments where id=${paymentId} and integration_id=${serviceId} ${lock ? tx`for update` : tx``}`
    requireState(p,404,'payment_not_found')
    return p
  }
  function tokenFor(sessionId) { return createHmac('sha256',sessionKey).update(sessionId).digest('base64url') }
  async function access(req, kind='payment') {
    const sessionId=id.parse(req.params.id)
    const token=bearer(req)
    requireState(/^[A-Za-z0-9_-]{43}$/.test(token),401,'invalid_session')
    const [session] = await sql`select * from checkout_sessions where id=${sessionId} and token_hash=${digest(token)}`
    requireState(session,401,'invalid_session')
    requireState(new Date(session.expires_at)>new Date()&&Boolean(session.refund_id)===(kind==='refund'),404,'session_not_found')
    const [payment] = await sql`select * from payments where id=${session.payment_id}`
    return {session,payment}
  }
  async function chargeSignatureCheck(sessionId,limit=60,connection=sql) {
    const [charged]=await connection`update checkout_sessions set signature_checks=signature_checks+1
      where id=${sessionId} and signature_checks<${limit} returning id`
    requireState(charged,429,'signature_check_limit')
  }
  async function chargeCreationQuota(tx,table,integrationId,limit,errorCode) {
    const [budget]=await tx`insert into ${tx(table)} as quota (integration_id,window_minute,requests)
      values(${integrationId},floor(extract(epoch from now())/60),1)
      on conflict(integration_id) do update set window_minute=greatest(quota.window_minute,excluded.window_minute),
        requests=case when quota.window_minute<excluded.window_minute then 1 else quota.requests+1 end
      where quota.window_minute<excluded.window_minute or quota.requests<${limit}
      returning integration_id`
    requireState(budget,429,errorCode)
  }
  async function idem(req,reply,principal,scope,input,fn) {
    const key=z.string().min(1).max(128).parse(req.headers['idempotency-key'])
    const fingerprint=digest(JSON.stringify(input))
    const outcome=await sql.begin(async tx => {
      await tx`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify([principal,scope,key])},0))`
      const [prior]=await tx`select * from idempotency_keys where principal=${principal} and scope=${scope} and key=${key}`
      if (prior) requireState(prior.request_hash===fingerprint,409,'idempotency_conflict')
      const result=await fn(tx,prior?.resource_id)
      if (!prior&&!result.problem) await tx`insert into idempotency_keys values (${principal},${scope},${key},${fingerprint},${result.id})`
      return {result,existing:Boolean(prior)}
    })
    if(outcome.result.problem) requireState(false,outcome.result.problem.status,outcome.result.problem.code)
    return reply.code(outcome.existing?200:201).header('Location',outcome.result.location).send(outcome.result.body)
  }
  const paymentView = p => ({
    payment_id:p.id, order_id:p.order_id, description:p.description, chain_id:Number(p.chain_id),
    token_address:p.token_address, recipient_address:p.recipient, payer_address:p.payer,
    amount:p.amount, status:p.status==='open' && new Date(p.expires_at)<=new Date()?'expired':p.status,
    created_at:p.created_at,expires_at:p.expires_at, confirmed_at:p.confirmed_at,
  })
  const refundView = r => ({refund_id:r.id,payment_id:r.payment_id,chain_id:Number(r.chain_id),
    amount:r.amount,reason:r.reason,status:r.status,confirmed_at:r.confirmed_at})
  async function settlementEvidence(connection,id,kind) {
    const field=kind==='refund'?connection`refund_id`:connection`payment_id`
    const [receipt]=await connection`select tx_hash,block_hash,block_number,log_index from transfer_evidence where ${field}=${id}`
    return receipt??null
  }
  app.get('/health',async () => { await sql`select 1`;return {ok:true} })
  app.post('/v1/payments',async (req,reply) => {
    const svc=service(req,'payments:write')
    requireState(chainId.safeParse(req.body?.chain_id).success,400,'invalid_chain_id')
    const input=fields.parse(req.body)
    const profile=findChain(config,input.chain_id)
    return idem(req,reply,svc.id,'payment',input,async (tx, prior) => {
      let p
      if (prior) p=await owned(tx,svc.id,prior)
      else {
        requireState(profile&&svc.methods.some(method=>method.chainId===input.chain_id),422,'chain_not_supported')
        requireState(findToken(profile,input.token_address) && svc.methods.some(m=>m.chainId===input.chain_id&&m.token===input.token_address),422,'payment_method_not_supported')
        // Serialize with a pause insert, whose foreign key locks this method row.
        const [method]=await tx`select 1 from integration_payment_methods where integration_id=${svc.id}
          and chain_id=${input.chain_id} and token_address=${input.token_address} for update`
        requireState(method,422,'payment_method_not_supported')
        const [paused]=await tx`select 1 from payment_method_pauses where integration_id=${svc.id}
          and chain_id=${input.chain_id} and token_address=${input.token_address}
          union all select 1 from payment_method_rollout_pauses where integration_id=${svc.id}
          and chain_id=${input.chain_id} and token_address=${input.token_address}`
        requireState(!paused,422,'payment_method_not_supported')
        const [rollout]=await tx`select exists(select 1 from active_payment_profiles) as promoted,
          exists(select 1 from payment_method_deploy_pauses where integration_id=${svc.id}
            and chain_id=${input.chain_id} and token_address=${input.token_address}) as deploying,
          (select version from active_payment_profiles where chain_id=${input.chain_id}) as version,
          exists(select 1 from active_payment_methods where integration_id=${svc.id}
            and chain_id=${input.chain_id} and token_address=${input.token_address}) as method_enabled`
        requireState(!rollout.deploying,503,'temporarily_unavailable')
        requireState(!rollout.promoted||rollout.version===profile.version,503,'payment_profile_not_active')
        requireState(!rollout.promoted||rollout.method_enabled,422,'payment_method_not_supported')
        await chargeCreationQuota(tx,'integration_order_quota',svc.id,120,'payment_order_rate_limit')
        const [saved]=await tx`insert into payments (id,integration_id,order_id,description,chain_id,profile_version,token_address,amount,recipient,expires_at)
          values (${randomUUID()},${svc.id},${input.order_id},${input.description},${input.chain_id},${profile.version},${input.token_address},${input.amount},${input.recipient_address},now()+interval '30 minutes')
          on conflict (integration_id,order_id) do nothing returning *`
        p=saved
        if (!p) {
          const [existing]=await tx`select * from payments where integration_id=${svc.id} and order_id=${input.order_id}`
          requireState(existing && Number(existing.chain_id)===input.chain_id && existing.token_address===input.token_address &&
            existing.amount===input.amount && existing.recipient===input.recipient_address && existing.description===input.description,409,'order_conflict')
          p=existing
        }
      }
      const body=paymentView(p)
      if(!svc.scopes.includes('payments:read')) {
        delete body.payer_address
        delete body.confirmed_at
      }
      return {id:p.id,location:'/v1/payments/'+p.id,body}
    })
  })
  app.get('/v1/payments/:id',async req=>{
    const svc=service(req,'payments:read')
    return sql.begin('isolation level repeatable read read only',async tx=>{
      const p=await owned(tx,svc.id,req.params.id)
      const [total]=await tx`select coalesce(sum(amount) filter(where status='confirmed'),0) confirmed,
        coalesce(sum(amount) filter(where status in ('requested','awaiting_signature','submitted','confirming','recovery_required')),0) reserved,
        coalesce(bool_or(id in (select refund_id from refund_reconciliation_blocks where payment_id=${p.id})),false) reconciliation_required
        from refunds where payment_id=${p.id}`
      const refund_status=total.confirmed==='0'?'none':BigInt(total.confirmed)===BigInt(p.amount)?'full':'partial'
      return {...paymentView(p),confirmed_refund_amount:total.confirmed,reserved_refund_amount:total.reserved,
        refund_status,refund_reconciliation_required:total.reconciliation_required,
        receipt:await settlementEvidence(tx,p.id,'payment'),
        refundable_amount:p.status==='confirmed'&&!total.reconciliation_required?String(BigInt(p.amount)-BigInt(total.confirmed)-BigInt(total.reserved)):'0'}
    })
  })
  app.get('/v1/payments',async req=>{
    const svc=service(req,'payments:read')
    const q=z.object({order_id:merchantText(128).optional(),status:z.enum(['open','processing','confirmed','expired','failed']).optional(),cursor:id.optional()}).strict().parse(req.query)
    const rows=await sql`select * from payments where integration_id=${svc.id}
      ${q.order_id?sql`and order_id=${q.order_id}`:sql``}
      ${q.status?sql`and (case when status='open' and expires_at<=now() then 'expired' else status end)=${q.status}`:sql``}
      ${q.cursor?sql`and id>${q.cursor}`:sql``} order by id limit 51`
    return {items:rows.slice(0,50).map(paymentView),next_cursor:rows.length>50?rows[49].id:null}
  })
  async function returnOriginAllowed(tx, integrationId, url) {
    const [row] = await tx`select 1 from integration_return_origins
      where integration_id=${integrationId} and origin=${url.origin}`
    return Boolean(row)
  }
  async function createSession(req,reply,kind) {
    const svc=service(req,kind==='refund'?'refunds:checkout':'payments:write'), entity=id.parse(req.params.id).toLowerCase()
    const input=kind==='payment'
      ? z.object({return_url:z.url().max(2048).optional()}).strict().parse(req.body ?? {})
      : z.object({}).strict().parse(req.body ?? {})
    const destination=input.return_url ? new URL(input.return_url) : undefined
    if (destination) {
      requireState(destination.protocol==='https:' && !destination.username && !destination.password &&
        destination.href.length<=2048,400,'invalid_return_url')
      input.return_url=destination.href
    }
    return idem(req,reply,svc.id,kind+':session:'+entity,input,async (tx,prior) => {
      let session,payment
      if (prior) {
        ;[session]=await tx`select * from checkout_sessions where id=${prior}`
        if(session)payment=await owned(tx,svc.id,session.payment_id)
      }
      else {
        let paymentId=entity
        if (kind==='refund') {
          const [r]=await tx`select r.payment_id from refunds r join payments p on p.id=r.payment_id
            where r.id=${entity} and p.integration_id=${svc.id}`
          requireState(r,404,'refund_not_found')
          paymentId=r.payment_id
        }
        await tx`select pg_advisory_xact_lock(hashtextextended(${'checkout-sessions:'+svc.id},0))`
        payment=await owned(tx,svc.id,paymentId)
        const [usage]=await tx`select count(*) as total,
          count(*) filter(where
            (s.refund_id is null and p.status in ('open','processing') and p.expires_at>now())
            or (s.refund_id is not null and r.status not in ('confirmed','failed','canceled'))) as active,
          count(*) filter(where
            (${kind==='payment'} and s.refund_id is null and p.id=${paymentId}) or s.refund_id=${kind==='refund'?entity:null}
          ) as same_operation
          from checkout_sessions s join payments p on p.id=s.payment_id left join refunds r on r.id=s.refund_id
          where p.integration_id=${svc.id} and s.expires_at>now()`
        requireState(Number(usage.total)<1000&&Number(usage.active)<100&&Number(usage.same_operation)<10,429,'checkout_session_limit')
        if (destination) requireState(await returnOriginAllowed(tx,svc.id,destination),422,'return_origin_not_allowed')
        const sessionId=randomUUID()
        const sessionToken=tokenFor(sessionId)
        ;[session]=await tx`insert into checkout_sessions (id,payment_id,refund_id,token_hash,session_token_box,expires_at,return_url)
          values (${sessionId},${paymentId},${kind==='refund'?entity:null},${digest(sessionToken)},${box.seal(sessionToken)},
            now()+interval '20 minutes',${input.return_url ?? null}) returning *`
      }
      requireState(session&&new Date(session.expires_at)>new Date(),409,'checkout_session_expired')
      const sessionToken=session.session_token_box?box.open(session.session_token_box):tokenFor(session.id)
      requireState(equalSecret(digest(sessionToken),session.token_hash),409,'checkout_session_token_unavailable')
      const path=(kind==='refund'?'/refund/':'/checkout/')+session.id
      return {id:session.id,location:'/v1'+(kind==='refund'?'/refund-checkout-sessions/':'/checkout-sessions/')+session.id,
        body:{checkout_session_id:session.id,chain_id:Number(payment.chain_id),checkout_url: new URL(path,widgetOrigin).href+'#'+sessionToken,expires_at:session.expires_at}}
    })
  }
  app.post('/v1/payments/:id/checkout-sessions',(req,reply)=>createSession(req,reply,'payment'))
  app.post('/v1/refunds/:id/checkout-sessions',(req,reply)=>createSession(req,reply,'refund'))
  app.get('/v1/checkout-sessions/:id',async req=>{
    const {session,payment:p}=await access(req)
    const profile=findChain(config,p.chain_id,p.profile_version), token=findToken(profile,p.token_address)
    requireState(profile&&token,503,'chain_config_unavailable')
    const svc=config.services.find(x=>x.id===p.integration_id)
    const returnUrl=p.status==='confirmed' && session.return_url &&
      await returnOriginAllowed(sql,p.integration_id,new URL(session.return_url)) ? session.return_url : null
    const {payment_id,description,chain_id,token_address,recipient_address,amount,status}=paymentView(p)
    const expires_at=new Date(Math.min(new Date(p.expires_at).getTime(),new Date(session.expires_at).getTime()))
    return {payment_id,description,chain_id,token_address,recipient_address,amount,status,expires_at,
      profile_version:profile.version,permit2_address:profile.permit2,token_symbol:token.symbol,token_decimals:token.decimals,
      merchant_name:svc?.name??null,...(returnUrl ? {return_url:returnUrl} : {})}
  })
  async function enqueueChainCheck({session,payment,kind,wallet,approvalHash=null}) {
    return sql.begin(async tx=>{
      if(kind==='allowance') {
        const [current]=await tx`select status,expires_at from payments where id=${payment.id} for share`
        requireState(current?.status==='open'&&deadlineEpoch(current.expires_at)>nowEpoch(),409,'payment_not_open')
      }
      await tx`select id from checkout_sessions where id=${session.id} for update`
      const [liveSession]=await tx`select 1 from checkout_sessions where id=${session.id} and expires_at>clock_timestamp()`
      requireState(liveSession,409,'checkout_session_expired')
      const [current]=await tx`select * from checkout_chain_checks where session_id=${session.id} and kind=${kind} and wallet=${wallet}`
      if(current && current.approval_tx_hash===approvalHash && !current.delivered_at &&
        (['queued','running'].includes(current.status)||Date.now()-new Date(current.observed_at).getTime()<5000))return current
      if(!current) {
        const [count]=await tx`select count(*) total from checkout_chain_checks where session_id=${session.id}`
        requireState(Number(count.total)<12,429,'wallet_check_limit')
      }
      if(kind==='allowance') {
        const [budget]=await tx`select coalesce(sum(request_count),0) used from checkout_chain_checks
          where session_id=${session.id} and kind='allowance'`
        requireState(Number(budget.used)<360,429,'allowance_check_limit')
      }
      const [job]=await tx`insert into checkout_chain_checks(id,session_id,payment_id,chain_id,kind,wallet,approval_tx_hash)
        values(${randomUUID()},${session.id},${payment.id},${payment.chain_id},${kind},${wallet},${approvalHash})
        on conflict(session_id,kind,wallet) do update set
          id=case when checkout_chain_checks.approval_tx_hash is distinct from excluded.approval_tx_hash
            then excluded.id else checkout_chain_checks.id end,
          approval_tx_hash=excluded.approval_tx_hash,
          status='queued',generation=checkout_chain_checks.generation+1,requested_at=now(),lease_until=null,
          request_count=checkout_chain_checks.request_count+1,
          observed_at=null,result=null,delivered_at=null returning *`
      return job
    })
  }
  const checkView=job=>({
    check_id:job.id,chain_id:Number(job.chain_id),
    status:job.status==='running'?'queued':job.status,
    ...(job.status==='complete'?{...job.result,approval_tx_hash:job.approval_tx_hash}:{}),
  })
  async function readCheckoutAllowance(session,payment,owner,connection=sql) {
    const profile=findChain(config,payment.chain_id,payment.profile_version)
    requireState(profile,503,'chain_config_unavailable')
    const [job]=await connection`select result from checkout_chain_checks where session_id=${session.id} and kind='allowance'
      and wallet=${owner} and status='complete' and observed_at>clock_timestamp()-interval '30 seconds'`
    requireState(job,409,'allowance_check_required')
    const {allowance}=job.result
    return {profile,allowance,approval_required:BigInt(allowance)<BigInt(payment.amount)}
  }
  app.post('/v1/checkout-sessions/:id/allowance-checks',async (req,reply)=>{
    const {session,payment}=await access(req)
    const {payer_address:wallet,approval_tx_hash:approvalHash}=z.object({
      payer_address:address,approval_tx_hash:hash.optional(),
    }).strict().parse(req.body)
    const job=await enqueueChainCheck({session,payment,kind:'allowance',wallet,approvalHash})
    return reply.code(['queued','running'].includes(job.status)?202:200).send(checkView(job))
  })
  app.get('/v1/checkout-sessions/:id/allowance-checks/:checkId',async req=>{
    const {session}=await access(req)
    const [job]=await sql`select * from checkout_chain_checks where id=${id.parse(req.params.checkId)}
      and session_id=${session.id} and kind='allowance'`
    requireState(job,404,'allowance_check_not_found')
    return checkView(job)
  })
  app.post('/v1/checkout-sessions/:id/approval-requests',async req=>{
    const {session,payment}=await access(req)
    const {payer_address:owner}=z.object({payer_address:address}).strict().parse(req.body)
    requireState(owner!==payment.recipient,422,'self_payment')
    requireState(payment.status==='open'&&deadlineEpoch(payment.expires_at)>nowEpoch(),409,'payment_not_open')
    const {profile,allowance,approval_required}=await readCheckoutAllowance(session,payment,owner)
    return {chain_id:Number(payment.chain_id),allowance:String(allowance),approval_required,
      transaction:approval_required?{
        from:owner,to:payment.token_address,chainId:'0x'+Number(payment.chain_id).toString(16),value:'0x0',
        data:encodeFunctionData({abi:tokenAbi,functionName:'approve',args:[profile.permit2,BigInt(payment.amount)]}),
      }:null}
  })
  app.post('/v1/checkout-sessions/:id/permit-requests',async (req,reply)=>{
    const {session,payment:p}=await access(req)
    const {payer_address:payer}=z.object({payer_address:address}).strict().parse(req.body)
    requireState(payer!==p.recipient,422,'self_payment')
    return idem(req,reply,session.id,'permit',{payer},async (tx,prior) => {
      let permit
      if(prior) [permit]=await tx`select * from permit_requests where id=${prior}`
      else {
        const locked=await owned(tx,p.integration_id,p.id,true)
        requireState(locked.status==='open' && deadlineEpoch(locked.expires_at)>nowEpoch(),409,'payment_not_open')
        const nonce=BigInt('0x'+randomBytes(32).toString('hex'))
        const deadline=Math.min(nowEpoch()+300,deadlineEpoch(locked.expires_at),deadlineEpoch(session.expires_at))
        const [issued]=await tx`select count(*) total from permit_requests where session_id=${session.id}`
        requireState(Number(issued.total)<12,429,'permit_issuance_limit')
        const {profile,approval_required}=await readCheckoutAllowance(session,locked,payer,tx)
        requireState(!approval_required,409,'approval_required')
        requireState(await settlementHasCapacity(tx,profile.chainId,profile.relayer,p.integration_id),429,'settlement_capacity_unavailable')
        const issuedAt=nowEpoch()
        requireState(deadlineEpoch(locked.expires_at)>issuedAt,409,'payment_not_open')
        requireState(deadline>issuedAt,409,'checkout_session_expired')
        ;[permit]=await tx`insert into permit_requests values(${randomUUID()},${session.id},${p.id},${p.chain_id},
          ${profile.permit2},${payer},${profile.relayer},${String(nonce)},${deadline}) returning *`
      }
      return {id:permit.id,location:'/v1/checkout-sessions/'+session.id,body:{permit_request_id:permit.id,typed_data:permitMessage(p,permit)}}
    })
  })
  app.post('/v1/checkout-sessions/:id/payment-attempts',async (req,reply)=>{
    const {session,payment:p}=await access(req)
    const input=z.object({permit_request_id:id,signature}).strict().parse(req.body)
    const [permit]=await sql`select * from permit_requests where id=${input.permit_request_id} and session_id=${session.id}`
    return idem(req,reply,session.id,'payment_attempt',input,async (tx,prior)=>{
      let attempt
      if(prior) [attempt]=await tx`select * from payment_attempts where id=${prior}`
      else {
        const locked=await owned(tx,p.integration_id,p.id,true)
        await chargeSignatureCheck(session.id,60,tx)
        if(!permit)return {problem:{status:422,code:'invalid_signature'}}
        requireState(locked.status==='open'&&deadlineEpoch(locked.expires_at)>nowEpoch(),409,'payment_not_open')
        requireState(Number(permit.deadline)>nowEpoch(),409,'permit_expired')
        const [used]=await tx`select id from payment_attempts where permit_request_id=${permit.id}`
        requireState(!used,409,'permit_already_submitted')
        const valid=await checkSignature(locked,permit,input.signature).catch(()=>false)
        if(!valid)return {problem:{status:422,code:'invalid_signature'}}
        await tx`select pg_advisory_xact_lock(hashtextextended(${'settlement-admission:'+p.chain_id+':'+permit.spender},0))`
        if(!await settlementHasCapacity(tx,p.chain_id,permit.spender,p.integration_id)) {
          return {problem:{status:429,code:'settlement_capacity_unavailable'}}
        }
        const admittedAt=nowEpoch()
        requireState(deadlineEpoch(locked.expires_at)>admittedAt,409,'payment_not_open')
        requireState(Number(permit.deadline)>admittedAt,409,'permit_expired')
        ;[attempt]=await tx`insert into payment_attempts(id,payment_id,chain_id,permit_request_id,signature_box,relayer_address)
          values(${randomUUID()},${p.id},${p.chain_id},${permit.id},${box.seal(input.signature)},${permit.spender}) returning *`
        await tx`update payments set status='processing' where id=${p.id}`
      }
      const status=['submission_unknown','reconciling'].includes(attempt.status)?'processing':attempt.status
      return {id:attempt.id,location:'/v1/checkout-sessions/'+session.id,body:{payment_attempt_id:attempt.id,payment_id:p.id,status}}
    })
  })
  app.post('/v1/payments/:id/refunds',async (req,reply)=>{
    const svc=service(req,'refunds:write'), input=refundFields.parse(req.body), p=await owned(sql,svc.id,req.params.id)
    requireState(p.status==='confirmed',409,'payment_not_confirmed')
    return idem(req,reply,svc.id,'refund:'+p.id,input,async (tx,prior)=>{
      let r
      if(prior) [r]=await tx`select * from refunds where id=${prior}`
      else {
        await owned(tx,svc.id,p.id,true)
        const [used]=await tx`select coalesce(sum(amount) filter (where status not in ('failed','canceled')),0) total,
          count(*) filter (where status not in ('confirmed','failed','canceled')) active,
          coalesce(bool_or(id in (select refund_id from refund_reconciliation_blocks where payment_id=${p.id})),false) reconciliation_required
          from refunds where payment_id=${p.id}`
        requireState(!used.reconciliation_required,409,'refund_reconciliation_required')
        requireState(Number(used.active)<25,429,'outstanding_refund_limit')
        requireState(BigInt(input.amount)+BigInt(used.total)<=BigInt(p.amount),409,'refund_amount_exceeded')
        await chargeCreationQuota(tx,'integration_refund_quota',svc.id,60,'refund_creation_rate_limit')
        ;[r]=await tx`insert into refunds(id,payment_id,chain_id,amount,reason,source_address)
          values(${randomUUID()},${p.id},${p.chain_id},${input.amount},${input.reason},${p.recipient}) returning *`
      }
      return {id:r.id,location:'/v1/refunds/'+r.id,body:refundView(r)}
    })
  })
  app.get('/v1/payments/:id/refunds',async req=>{
    const p=await owned(sql,service(req,'refunds:read').id,req.params.id)
    const {cursor}=z.object({cursor:id.optional()}).strict().parse(req.query)
    const rows=await sql`select * from refunds where payment_id=${p.id}
      ${cursor?sql`and id>${cursor}`:sql``} order by id limit 101`
    return {items:rows.slice(0,100).map(refundView),next_cursor:rows.length>100?rows[99].id:null}
  })
  async function ownedRefund(req,scope,connection=sql) {
    const svc=service(req,scope), refundId=id.parse(req.params.id)
    const [r]=await connection`select r.* from refunds r join payments p on p.id=r.payment_id where r.id=${refundId} and p.integration_id=${svc.id}`
    requireState(r,404,'refund_not_found')
    return r
  }
  app.get('/v1/refunds/:id',async req=>sql.begin('isolation level repeatable read read only',async tx=>{
    const refund=await ownedRefund(req,'refunds:read',tx)
    const recovery=refund.first_delivered_at&&refund.expected_nonce!==null&&refund.prepared_block!==null&&
      ['awaiting_signature','submitted','confirming','recovery_required'].includes(refund.status)
      ? {reserved_nonce:String(refund.expected_nonce),preparation_block:String(refund.prepared_block)} : null
    return {...refundView(refund),recovery,receipt:await settlementEvidence(tx,refund.id,'refund')}
  }))
  app.post('/v1/refunds/:id/cancellations',async req=>{
    const r=await ownedRefund(req,'refunds:write')
    return sql.begin(async tx=>{
      const [current]=await tx`select * from refunds where id=${r.id} for update`
      const [submission]=await tx`select tx_hash from refund_transaction_submissions
        where refund_id=${r.id} and (wallet_associated or rejected_at is null) limit 1`
      const undelivered=['awaiting_signature','recovery_required'].includes(current.status) &&
        !current.first_delivered_at&&!current.observed_transfer_hash&&!submission
      requireState(['requested','canceled'].includes(current.status)||undelivered,409,'refund_already_prepared')
      const [updated]=await tx`update refunds set status='canceled' where id=${r.id} returning *`
      return refundView(updated)
    })
  })
  function checkoutRefundChallenge(session,p,r,kind,txHash) {
    return refundChallenge({
      origin:widgetOrigin,chainId:p.chain_id,refundId:r.id,sessionId:session.id,source:p.recipient,
      recipient:p.payer,token:p.token_address,amount:r.amount,expiresAt:session.expires_at,
    },kind,txHash)
  }
  app.get('/v1/refund-checkout-sessions/:id',async req=>{
    const {session,payment:p}=await access(req,'refund')
    const [r]=await sql`select * from refunds where id=${session.refund_id}`
    const [discovered]=r.status==='recovery_required'&&!r.observed_transfer_hash?
      await sql`select tx_hash,replacement_hash from refund_transaction_submissions where refund_id=${r.id}
        and finalized_revert_at is not null and rejected_at is null and completed_at is null
        order by (replacement_hash is not null) desc,wallet_associated desc,finalized_revert_at desc limit 1`:[]
    const [replacement]=r.status==='recovery_required'&&r.observed_transfer_hash&&!r.observed_transfer_conflict?
      await sql`select replacement_hash from refund_transaction_submissions where refund_id=${r.id}
        and tx_hash=${r.observed_transfer_hash} and replacement_hash is not null and rejected_at is null and completed_at is null`:[]
    const recoveredHash=r.observed_transfer_conflict?null:replacement?.replacement_hash??r.observed_transfer_hash??discovered?.replacement_hash??discovered?.tx_hash
    const [associated]=r.status==='recovery_required'&&recoveredHash?await sql`select 1
      from refund_transaction_submissions where refund_id=${r.id} and tx_hash=${recoveredHash}
      and wallet_associated and rejected_at is null and completed_at is null`:[]
    const profile=findChain(config,p.chain_id,p.profile_version)
    const token=findToken(profile,p.token_address)
    requireState(token,503,'chain_config_unavailable')
    return {...refundView(r),delivery_recorded:Boolean(r.first_delivered_at),profile_version:profile.version,permit2_address:profile.permit2,expires_at:session.expires_at,
      source_address:p.recipient,recipient_address:p.payer,token_address:p.token_address,
      token_symbol:token.symbol,token_decimals:token.decimals,
      ...(r.observed_transfer_conflict?{operator_reconciliation_required:true}:{}),
      ...(associated?{reconciliation_pending:true}:r.status==='recovery_required'&&recoveredHash?{recovered_tx_hash:recoveredHash}:{}),
      ...(!['confirmed','failed','canceled'].includes(r.status)?{wallet_challenge:checkoutRefundChallenge(session,p,r,'prepare'),
        wallet_association_challenge:checkoutRefundChallenge(session,p,r,'associate')}:{})}
  })
  app.post('/v1/refund-checkout-sessions/:id/transaction-requests',refundRoute,async (req,reply)=>{
    const {session,payment:p}=req.refundAccess
    const {wallet,wallet_proof}=z.object({wallet:address,wallet_proof:signature.optional()}).strict().parse(req.body)
    requireState(wallet===p.recipient,422,'wrong_refund_wallet')
    const [r]=await sql`select * from refunds where id=${session.refund_id}`
    requireState(['requested','awaiting_signature','recovery_required'].includes(r.status),409,'refund_not_signable')
    const challenge=checkoutRefundChallenge(session,p,r,'prepare')
    requireState(wallet_proof,422,'refund_wallet_proof_required')
    requireState(!r.first_delivered_at,409,'refund_delivery_exists')
    const proofHash=digest(JSON.stringify([challenge,wallet_proof]))
    if(!session.refund_wallet_proof_hash || !equalSecret(session.refund_wallet_proof_hash,proofHash)) {
      // Keep part of the session budget available to register the on-chain hash.
      await chargeSignatureCheck(session.id,40)
      const verified=await verifyMessage({address:wallet,message:challenge,signature:wallet_proof}).catch(()=>false)
      requireState(verified,422,'refund_wallet_proof_required')
      await sql`update checkout_sessions set refund_wallet_proof_hash=${proofHash} where id=${session.id}`
    }
    const job=await enqueueChainCheck({session,payment:p,kind:'refund_preparation',wallet})
    requireState(job.result?.reason!=='refund_source_unsupported',422,'refund_source_unsupported')
    requireState(job.result?.reason!=='refund_source_unfunded',422,'refund_source_unfunded')
    requireState(job.result?.reason!=='refund_token_balance_insufficient',422,'refund_token_balance_insufficient')
    requireState(job.result?.reason!=='refund_transfer_unavailable',422,'refund_transfer_unavailable')
    requireState(job.result?.reason!=='refund_nonce_unavailable',409,'refund_nonce_unavailable')
    requireState(job.result?.reason!=='refund_reconciliation_required',409,'refund_reconciliation_required')
    if(job.status!=='complete') return reply.code(202).send({refund_id:r.id,status:'checking'})
    return sql.begin(async tx=>{
      await owned(tx,p.integration_id,p.id,true)
      requireState(!await hasRefundConflict(tx,p.id),409,'refund_reconciliation_required')
      const [checked]=await tx`select id from checkout_chain_checks where id=${job.id}
        and generation=${job.generation} and status='complete' and delivered_at is null
        and observed_at>clock_timestamp()-interval '5 seconds' for update`
      const [current]=await tx`select * from refunds where id=${r.id} for update`
      requireState(!current.first_delivered_at,409,'refund_delivery_exists')
      if(!checked||current.status!=='awaiting_signature'||job.result?.nonce!==String(current.expected_nonce)||
        job.result?.prepared_block!==String(current.prepared_block)) {
        return reply.code(202).send({refund_id:r.id,status:'checking'})
      }
      const [delivery]=await tx`update checkout_chain_checks set delivered_at=clock_timestamp() where id=${checked.id}
        and exists(select 1 from checkout_sessions where id=${session.id} and expires_at>clock_timestamp())
        returning delivered_at`
      requireState(delivery,409,'checkout_session_expired')
      await tx`update refunds set first_delivered_at=${delivery.delivered_at}
        where id=${current.id} and first_delivered_at is null`
      return {refund_id:r.id,status:'awaiting_signature',transaction:{
        chainId:'0x'+Number(p.chain_id).toString(16),from:p.recipient,to:p.token_address,
        nonce:'0x'+BigInt(current.expected_nonce).toString(16),value:'0x0',data:refundData(p.payer,current.amount)}}
    })
  })
  app.post('/v1/refund-checkout-sessions/:id/transaction-candidates',refundRoute,async(req,reply)=>{
    const {session,payment:p}=req.refundAccess
    const {tx_hash:txHash,wallet_proof}=z.object({tx_hash:hash,wallet_proof:signature}).strict().parse(req.body)
    const [refund]=await sql`select * from refunds where id=${session.refund_id}`
    requireState(refund,404,'refund_not_found')
    const challenge=checkoutRefundChallenge(session,p,refund,'associate',txHash)
    const proofHash=digest(JSON.stringify([challenge,wallet_proof]))
    const [accepted]=await sql`select wallet_associated,rejected_at,association_proof_hash
      from refund_transaction_submissions where refund_id=${refund.id} and tx_hash=${txHash}`
    const terminalRefund=['confirmed','failed','canceled'].includes(refund.status)
    const registeredProof=accepted?.wallet_associated&&(!accepted.rejected_at||terminalRefund)&&
      accepted.association_proof_hash&&equalSecret(accepted.association_proof_hash,proofHash)
    if(!registeredProof) {
      await chargeSignatureCheck(session.id)
      const verified=await verifyMessage({address:p.recipient,message:challenge,signature:wallet_proof}).catch(()=>false)
      requireState(verified,422,'refund_wallet_proof_required')
    }
    return idem(req,reply,session.id,'refund_hash',{txHash},async (tx,prior)=>{
      await tx`select id from checkout_sessions where id=${session.id} for update`
      if(!prior) {
        const [keys]=await tx`select count(*) total from idempotency_keys
          where principal=${session.id} and scope='refund_hash'`
        requireState(Number(keys.total)<60,429,'refund_registration_limit')
      }
      const [r]=await tx`select * from refunds where id=${session.refund_id} for update`
      const [liveSession]=await tx`select 1 from checkout_sessions where id=${session.id} and expires_at>clock_timestamp()`
      requireState(liveSession,409,'checkout_session_expired')
      if(prior) {
        return {id:r.id,location:'/v1/refund-checkout-sessions/'+session.id,body:{refund_id:r.id,tx_hash:txHash}}
      }
      requireState(['awaiting_signature','submitted','confirming','recovery_required'].includes(r.status),409,'refund_not_prepared')
      requireState(checkoutRefundChallenge(session,p,r,'associate',txHash)===challenge,409,'refund_details_changed')
      requireState(r.first_delivered_at,409,'refund_not_delivered')
      const [registered]=await tx`select rejected_at,wallet_associated from refund_transaction_submissions where refund_id=${r.id} and tx_hash=${txHash}`
      const associating=!registered||registered.rejected_at||!registered.wallet_associated
      if(associating) {
        requireState(!registeredProof,409,'refund_retry_registration')
        const [active]=await tx`select count(*) total from refund_transaction_submissions where refund_id=${r.id}
          and tx_hash<>${txHash} and rejected_at is null and completed_at is null`
        if((!registered||registered.rejected_at)&&Number(active.total)>=8) {
          const [verifiedReplacement]=await tx`select 1 from refund_transaction_submissions
            where refund_id=${r.id} and (tx_hash=${r.observed_transfer_hash} or finalized_revert_at is not null)
              and replacement_hash=${txHash} and replacement_block_hash is not null
              and rejected_at is null and completed_at is null`
          requireState(verifiedReplacement,429,'refund_candidate_limit')
        }
        await tx`insert into refund_transaction_submissions (chain_id,tx_hash,refund_id,wallet_associated,association_proof_hash)
          values (${p.chain_id},${txHash},${r.id},true,${proofHash})
          on conflict (refund_id,tx_hash) do update set submitted_at=now(),checked_at=null,rejected_at=null,
            scanned_through_block=null,scanned_through_hash=null,wallet_associated=true,association_proof_hash=excluded.association_proof_hash`
        // A scan performed before wallet association cannot establish the final payout boundary.
        await tx`update refund_transaction_submissions set replacement_scan_block=null,replacement_scan_hash=null,
          replacement_payout_seen=false,scan_target_block=null,scan_target_hash=null,scan_continue_at=null
          where refund_id=${r.id} and (tx_hash=${txHash} or replacement_hash=${txHash})
            and rejected_at is null and completed_at is null`
      }
      await tx`update refunds set scan_generation=scan_generation+${associating?1:0},
        status=case when status='awaiting_signature' then 'submitted' else status end where id=${r.id}`
      return {id:r.id,location:'/v1/refund-checkout-sessions/'+session.id,body:{refund_id:r.id,tx_hash:txHash}}
    })
  })
  return app
}
