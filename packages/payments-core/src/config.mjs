import { profileError } from './chain-profiles.mjs'
export { findChain } from './chain-profiles.mjs'
import { checkServerIdentity } from 'node:tls'
import { readFileSync } from 'node:fs'
import { randomBytes, createHash, createCipheriv, createDecipheriv, timingSafeEqual } from 'node:crypto'
import postgres from 'postgres'
import { z } from 'zod'
import { maxUint256, zeroAddress } from 'viem'

export const address = z.string().regex(/^0x[\da-f]{40}$/i).transform(s => s.toLowerCase()).refine(s => s !== zeroAddress)
export const hash = z.string().regex(/^0x[\da-f]{64}$/i).transform(s => s.toLowerCase())
export const amount = z.string().regex(/^[1-9][0-9]{0,77}$/).refine(n => BigInt(n) <= maxUint256)
export const chainId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
const secret = z.string().min(32)
const webUrl = z.url().refine(s => {
  const url=URL.parse(s)
  return url!==null&&!url.username&&!url.password&&(url.protocol==='https:'||
    (url.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(url.hostname)))
})
const privateGatewayOrigins = new Set([
  'http://gateway.payments-develop.internal:4407',
  'http://gateway.payments-production.internal:4407',
])
const gatewayUrl = z.union([webUrl, z.url().refine(s => privateGatewayOrigins.has(s))])
const scope = z.enum(['payments:read','payments:write','refunds:read','refunds:write','refunds:checkout'])
const apiKeySchema=secret.regex(/^[\x21-\x7e]+$/,'Payments API keys must contain only visible ASCII characters')
const credential = z.object({apiKey:apiKeySchema,scopes:z.array(scope).min(1)})
export const integrationCredentials = service => service.credentials ?? [{apiKey:service.apiKey,scopes:scope.options}]
const profile = z.object({
  chainId, version: z.number().int().positive().max(2147483647), active:z.boolean().optional(), permit2: address, relayer: address,
  rpc: webUrl, megaFuel: webUrl.optional(),
  maxGas: amount, maxGasPrice: amount,
  dailyDirectGasBudget: amount.default('10000000000000000'),
  dailyIntegrationGasBudget: amount.default('2000000000000000'),
  tokens: z.array(z.object({ address, symbol: z.string().max(20), decimals: z.number().int().min(0).max(36) }))
    .refine(tokens=>new Set(tokens.map(token=>token.address)).size===tokens.length,'Duplicate Payments profile token'),
})
const integration = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/), apiKey: apiKeySchema.optional(), credentials:z.array(credential).min(1).optional(),
  name: z.string().max(100),
  webhookUrl: webUrl.optional(), webhookSecret: secret.optional(),
  methods: z.array(z.object({ chainId, token: address })),
}).strict().refine(s => s.webhookUrl ? Boolean(s.webhookSecret) : !s.webhookSecret)
  .refine(s => s.apiKey ? !s.credentials : Boolean(s.credentials))
  .refine(s=>new Set(s.methods.map(method=>method.chainId+':'+method.token)).size===s.methods.length,{
    path:['methods'],message:'Duplicate Payments integration method',
  })

export function loadConfig(raw = process.env.PAYMENTS_CONFIG_JSON) {
  const path = process.env.PAYMENTS_CONFIG_FILE
  if (!raw && !path) throw Error('PAYMENTS_CONFIG_JSON or PAYMENTS_CONFIG_FILE is required')
  const encoded = raw ?? readFileSync(path, 'utf8')
  let parsed
  try {
    parsed = JSON.parse(encoded)
  } catch {
    throw Error('Payments configuration must be valid JSON')
  }
  return z.object({ widgetOrigin: webUrl, gatewayOrigin: gatewayUrl, chains: z.array(profile).min(1).superRefine((chains,ctx)=>{
      const message=profileError(chains)
      if(message)ctx.addIssue({code:'custom',message})
    }),
    services: z.array(integration).min(1).superRefine((services,ctx)=>{
      if(new Set(services.map(service=>service.id)).size!==services.length) {
        ctx.addIssue({code:'custom',message:'Duplicate Payments integration ID'})
      }
      const keys=services.flatMap(service=>integrationCredentials(service).map(credential=>credential.apiKey))
      if(new Set(keys).size!==keys.length)ctx.addIssue({code:'custom',message:'Duplicate Payments integration credential'})
      const webhooks=services.flatMap(service=>service.webhookSecret?[service.webhookSecret]:[])
      if(new Set(webhooks).size!==webhooks.length)ctx.addIssue({code:'custom',message:'Duplicate Payments webhook secret'})
      if(webhooks.some(webhook=>keys.includes(webhook)))ctx.addIssue({code:'custom',message:'Payments API and webhook credentials must differ'})
    }),
  }).parse(parsed)
}
export function signerDatabaseUrl(runtimeUrl, password) {
  if (typeof password !== 'string' || !password) throw Error('signer_database_password_missing')
  const url = new URL(runtimeUrl)
  url.username = 'mpc_payments_signer'
  url.password = password
  return url.toString()
}
export function databaseTls(host,caFile=process.env.PAYMENTS_DB_CA_FILE??'/app/rds-root-ca.pem') {
  return {
    ca:readFileSync(caFile,'utf8'),rejectUnauthorized:true,
    checkServerIdentity:(_hostname,certificate)=>checkServerIdentity(host,certificate),
  }
}
export function db(url = process.env.DATABASE_URL) {
  if (!url) throw Error('DATABASE_URL is required')
  const options={max:8,connect_timeout:5,idle_timeout:30}
  if(!process.env.PAYMENTS_DB_CA_FILE)return postgres(url,options)
  const target=new URL(url)
  target.searchParams.delete('sslmode')
  return postgres(target.toString(),{...options,ssl:databaseTls(target.hostname)})
}
export const digest = value => createHash('sha256').update(value).digest('hex')
export const calldataDigest = data => digest(Buffer.from(data.slice(2),'hex'))
export function equalSecret(supplied, expected) {
  const actualBytes = Buffer.from(supplied)
  const expectedBytes = Buffer.from(expected)
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes)
}
export function envelope(encoded = process.env.PAYMENTS_ENCRYPTION_KEY ?? '') {
  if (!/^[0-9a-f]{64}$/i.test(encoded)) throw Error('PAYMENTS_ENCRYPTION_KEY must be 32 bytes hex')
  const key = Buffer.from(encoded, 'hex')
  return {
    seal(value) {
      const nonce = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, nonce)
      return Buffer.concat([nonce, cipher.update(value, 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64')
    },
    open(value) {
      const raw = Buffer.from(value, 'base64')
      const cipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12))
      cipher.setAuthTag(raw.subarray(-16))
      return Buffer.concat([cipher.update(raw.subarray(12, -16)), cipher.final()]).toString('utf8')
    },
  }
}
export async function hasRefundConflict(sql,paymentId) {
  const [conflict]=await sql`select 1 from refund_reconciliation_blocks where payment_id=${paymentId} limit 1`
  return Boolean(conflict)
}
export async function settlementHasCapacity(sql,chainId,relayer,integrationId,excludeAttempt=null) {
  const [capacity]=await sql`with sampled as (select floor(extract(epoch from clock_timestamp())) as now)
    select count(*) filter (where q.deadline>sampled.now and (not a.budget_deferred or a.relayer_nonce is not null)) live,
      count(*) filter (where q.deadline>sampled.now and p.integration_id=${integrationId}) integration_live,
      bool_or(q.deadline<=sampled.now and a.relayer_nonce is not null) blocked
    from payment_attempts a join permit_requests q on q.id=a.permit_request_id
    join payments p on p.id=a.payment_id cross join sampled
    where a.chain_id=${chainId} and a.relayer_address=${relayer} and a.id is distinct from ${excludeAttempt}::uuid
      and a.status not in ('confirmed','failed') and a.nonce_consumed_at is null`
  return !capacity.blocked&&Number(capacity.live)<12&&Number(capacity.integration_live)<12
}
export const findToken = (profile, token) => profile?.tokens.find(t => t.address === token)
export async function seedConfig(sql, config) {
  await sql.begin(async tx => {
    for (const c of config.chains) {
      await tx`insert into chains values (${c.chainId}) on conflict do nothing`
      await tx`insert into chain_profiles(chain_id,version,permit2_address,relayer_address)
        values(${c.chainId},${c.version},${c.permit2},${c.relayer})
        on conflict(chain_id,version) do update set relayer_address=excluded.relayer_address
        where chain_profiles.relayer_address is null and chain_profiles.permit2_address=excluded.permit2_address`
      const [snapshot]=await tx`select permit2_address,relayer_address from chain_profiles where chain_id=${c.chainId} and version=${c.version}`
      if(snapshot.permit2_address!==c.permit2||snapshot.relayer_address!==c.relayer) throw Error('chain_profile_version_conflict')
      for (const t of c.tokens) {
        await tx`insert into chain_tokens values (${c.chainId},${t.address},${t.decimals}) on conflict do nothing`
        const [token]=await tx`select decimals from chain_tokens where chain_id=${c.chainId} and address=${t.address}`
        if(token.decimals!==t.decimals) throw Error('token_decimals_conflict')
        await tx`insert into chain_profile_tokens (chain_id,version,token_address,symbol)
          values(${c.chainId},${c.version},${t.address},${t.symbol})
          on conflict (chain_id,version,token_address) do update set symbol=excluded.symbol where chain_profile_tokens.symbol is null`
        const [published]=await tx`select symbol from chain_profile_tokens
          where chain_id=${c.chainId} and version=${c.version} and token_address=${t.address}`
        if(published.symbol!==t.symbol)throw Error('token_symbol_profile_conflict')
      }
    }
    for (const s of config.services) {
      await tx`insert into integrations values (${s.id}) on conflict do nothing`
      for (const m of s.methods) await tx`insert into integration_payment_methods values (${s.id},${m.chainId},${m.token}) on conflict do nothing`
    }
  })
}
