import { getAbiItem } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { z } from 'zod'
import { calldataDigest, equalSecret, findChain, findToken } from './config.mjs'
import { checkSignature, getClient, permitAbi, permitData, tokenAbi } from './evm.mjs'
import { assertNotDevKey } from '../../config/src/dev-keys.ts'

export const retryableSigningErrors=new Set([
  'direct_gas_budget_exceeded','gas_price_unavailable','gas_limit_exceeded','gas_price_exceeded','relayer_unfunded',
])
export function signerAccount(config, privateKey) {
  if (typeof privateKey !== 'string' || !/^0x[\da-f]{64}$/i.test(privateKey)) throw Error('invalid_signer_key')
  let account
  try {
    account = privateKeyToAccount(privateKey)
  } catch {
    throw Error('invalid_signer_key')
  }
  const chains=new Set(config.chains.map(profile=>profile.chainId))
  if ([...chains].some(chainId=>findChain(config,chainId).relayer!==account.address.toLowerCase())) {
    throw Error('signer_address_mismatch')
  }
  for(const chainId of chains) assertNotDevKey('PAYMENTS_SIGNER_PRIVATE_KEY',account.address,chainId)
  return account
}

function developmentKey(profile,env=process.env) {
  if(profile.chainId===31337&&['127.0.0.1','localhost'].includes(new URL(profile.rpc).hostname)) {
    return env.PAYMENTS_LOCAL_SIGNING_KEY
  }
  if(profile.chainId===97&&env.PAYMENTS_ENABLE_TESTNET_SIGNER==='1'&&new URL(profile.rpc).protocol==='https:') {
    return env.PAYMENTS_TESTNET_SIGNING_KEY
  }
}
export function requireDevelopmentSigners(config,env=process.env) {
  for(const chainId of new Set(config.chains.map(profile=>profile.chainId))) {
    const profile=findChain(config,chainId)
    const key=developmentKey(profile,env)
    if(!key)throw Error('signer_not_configured')
    signerAccount({chains:[profile]},key)
  }
}
async function requireSigningLease(sql, attempt, generation) {
  const [owned]=await sql`select (clock_timestamp() at time zone 'UTC')::date::text as day,
    exists(select 1 from payments_signing_pauses where chain_id=a.chain_id) as paused
    from payment_attempts a join payments p on p.id=a.payment_id
    where a.id=${attempt.id} and a.lease_generation=${generation} and a.lease_until>clock_timestamp()
      and a.relayer_address=${attempt.relayer_address} and a.relayer_nonce=${attempt.relayer_nonce}
      and a.calldata_hash=${attempt.calldata_hash} and a.nonce_consumed_at is null
      and a.status not in ('confirmed','failed','reconciling') and p.status='processing'`
  if(!owned)throw Error('signing_lease_unavailable')
  if(owned.paused)throw Error('payments_signing_paused')
  return owned.day
}

async function reserveDirectGas(sql, attempt, payment, profile, generation, fees) {
  return sql.begin(async tx=>{
    await tx`select pg_advisory_xact_lock(hashtextextended(${'payments-gas:'+payment.chain_id},0))`
    await requireSigningLease(tx,attempt,generation)
    const [{day:budgetDay}]=await tx`select (clock_timestamp() at time zone 'UTC')::date::text as day`
    const [previous]=await tx`select *,budget_date=${budgetDay}::date as current_day
      from direct_gas_reservations where attempt_id=${attempt.id} order by budget_date desc limit 1`
    if(previous) {
      if(previous.chain_id!==attempt.chain_id || previous.integration_id!==payment.integration_id ||
        previous.relayer_address!==attempt.relayer_address || previous.relayer_nonce!==attempt.relayer_nonce ||
        !previous.calldata_hash || !equalSecret(previous.calldata_hash,attempt.calldata_hash)) {
        throw Error('direct_gas_reservation_binding_mismatch')
      }
      if(previous.current_day) {
        if(!previous.gas_limit||!previous.gas_price) throw Error('direct_gas_reservation_parameters_missing')
        return {gas:BigInt(previous.gas_limit),gasPrice:BigInt(previous.gas_price),budgetDay}
      }
    }
    const cost=fees.gas*fees.gasPrice
    const [limits]=await tx`select coalesce(sum(max_cost),0) chain_total,
      coalesce(sum(max_cost) filter (where integration_id=${payment.integration_id}),0) integration_total
      from direct_gas_reservations where chain_id=${payment.chain_id} and budget_date=${budgetDay}::date`
    if(BigInt(limits.chain_total)+cost>BigInt(profile.dailyDirectGasBudget) ||
      BigInt(limits.integration_total)+cost>BigInt(profile.dailyIntegrationGasBudget)) throw Error('direct_gas_budget_exceeded')
    await requireSigningLease(tx,attempt,generation)
    await tx`insert into direct_gas_reservations (attempt_id,chain_id,integration_id,budget_date,max_cost,relayer_address,relayer_nonce,calldata_hash,gas_limit,gas_price)
      values (${attempt.id},${payment.chain_id},${payment.integration_id},${budgetDay}::date,${String(cost)},${attempt.relayer_address},${attempt.relayer_nonce},${attempt.calldata_hash},${String(fees.gas)},${String(fees.gasPrice)})`
    return {...fees,budgetDay}
  })
}

async function requireSigningEnabled(sql,chainId) {
  const [result]=await sql`select (clock_timestamp() at time zone 'UTC')::date::text as day,
    exists(select 1 from payments_signing_pauses where chain_id=${chainId}) as paused`
  if(result.paused)throw Error('payments_signing_paused')
  return result.day
}

export async function signAttempt({sql,config,box,account},input) {
  const {attemptId,generation,mode}=z.object({attemptId:z.uuid(),generation:z.number().int().positive(),
    mode:z.enum(['sponsored','direct'])}).strict().parse(input)
  const [attempt]=await sql`select * from payment_attempts where id=${attemptId}
      and lease_generation=${generation} and lease_until>clock_timestamp() and status not in ('confirmed','failed','reconciling')`
  if(!attempt||attempt.relayer_nonce===null) throw Error('signing_lease_unavailable')
  const [payment]=await sql`select * from payments where id=${attempt.payment_id} and status='processing'`
  const [permit]=await sql`select * from permit_requests where id=${attempt.permit_request_id} and payment_id=${attempt.payment_id}`
  if(!payment||!permit||Number(permit.deadline)<=Date.now()/1000) throw Error('payment_signature_expired')
  const profile=findChain(config,payment.chain_id,payment.profile_version)
  if(!profile||attempt.chain_id!==payment.chain_id||profile.relayer!==attempt.relayer_address||profile.relayer!==permit.spender||profile.permit2!==permit.permit2_address) {
    throw Error('signing_profile_mismatch')
  }
  await requireSigningEnabled(sql,payment.chain_id)
  const service=config.services.find(item=>item.id===payment.integration_id)
  if(!findToken(profile,payment.token_address) || !service?.methods.some(method=>
    method.chainId===profile.chainId && method.token===payment.token_address)) throw Error('signing_method_not_allowed')
  const userSignature=box.open(attempt.signature_box)
  if(!await checkSignature(payment,permit,userSignature)) throw Error('invalid_payment_signature')
  const data=await permitData(payment,permit,userSignature)
  if(!attempt.calldata_hash || !equalSecret(attempt.calldata_hash,calldataDigest(data))) throw Error('calldata_mismatch')
  const rpc=getClient(profile)
  if(await rpc.getChainId()!==profile.chainId) throw Error('chain_mismatch')
  const saved=mode==='direct'?await sql`select gas_limit,gas_price from direct_gas_reservations
    where attempt_id=${attempt.id} and budget_date=(now() at time zone 'UTC')::date`:[]
  const draft={account:profile.relayer,to:profile.permit2,data,value:0n}
  const gas=saved[0]?.gas_limit?BigInt(saved[0].gas_limit):(await rpc.estimateGas(draft))*12n/10n
  const gasPrice=mode==='sponsored'?0n:saved[0]?.gas_price?BigInt(saved[0].gas_price):await rpc.getGasPrice().catch(()=>{throw Error('gas_price_unavailable')})
  if(mode==='sponsored'&&!profile.megaFuel) throw Error('sponsorship_unavailable')
  const spendingPolicy=findChain(config,payment.chain_id)
  const validateFees=(fees)=>{
    if(mode==='direct'&&fees.gasPrice<=0n)throw Error('gas_price_unavailable')
    if(fees.gas<=0n)throw Error('gas_limit_exceeded')
    if(fees.gas>BigInt(profile.maxGas)||fees.gas>BigInt(spendingPolicy.maxGas)) throw Error('gas_limit_exceeded')
    if(fees.gasPrice>BigInt(profile.maxGasPrice)||fees.gasPrice>BigInt(spendingPolicy.maxGasPrice)) throw Error('gas_price_exceeded')
  }
  validateFees({gas,gasPrice})
  const balance=mode==='direct'?await rpc.getBalance({address:profile.relayer}):0n
  if(balance<gas*gasPrice) throw Error('relayer_unfunded')
  const localKey = account ? undefined : developmentKey(profile)
  const signer = account ?? (localKey ? privateKeyToAccount(localKey) : undefined)
  if (!signer) throw Error('signer_not_configured')
  if (signer.address.toLowerCase() !== profile.relayer) throw Error('signer_address_mismatch')
  assertNotDevKey(account?'PAYMENTS_SIGNER_PRIVATE_KEY':'PAYMENTS_TESTNET_SIGNING_KEY',signer.address,profile.chainId)
  let fees={gas,gasPrice}
  if(mode==='direct')fees=await reserveDirectGas(sql,attempt,payment,spendingPolicy,generation,fees)
  const signingDay=await requireSigningLease(sql,attempt,generation)
  if(mode==='direct'&&fees.budgetDay!==signingDay) {
    fees=await reserveDirectGas(sql,attempt,payment,spendingPolicy,generation,fees)
    if(fees.budgetDay!==await requireSigningLease(sql,attempt,generation))throw Error('gas_budget_window_changed')
  }
  validateFees(fees)
  if(balance<fees.gas*fees.gasPrice)throw Error('relayer_unfunded')
  if(Number(permit.deadline)<=Date.now()/1000)throw Error('payment_signature_expired')
  return signer.signTransaction({type:'legacy',chainId:profile.chainId,nonce:Number(attempt.relayer_nonce),to:profile.permit2,
    data,value:0n,gas:fees.gas,gasPrice:fees.gasPrice})
}

async function checkTokenRpc(rpc,profile,token,blockNumber) {
  const decimals=await rpc.readContract({address:token.address,abi:tokenAbi,functionName:'decimals',blockNumber})
  if(decimals!==token.decimals)throw Error('payments_token_decimals_mismatch')
  await rpc.getLogs({address:token.address,event:getAbiItem({abi:tokenAbi,name:'Transfer'}),
    args:{from:profile.relayer},fromBlock:blockNumber,toBlock:blockNumber})
}

// Readiness separately checks historical profiles still needed for settlement or refunds.
export async function checkDeploymentTokens(config,{createClient=getClient}={}) {
  for(const chainId of new Set(config.chains.map(profile=>profile.chainId))) {
    const profile=findChain(config,chainId)
    const rpc=createClient(profile)
    if(await rpc.getChainId()!==profile.chainId)throw Error('chain_mismatch')
    const block=await rpc.getBlock({blockTag:'finalized'})
    if(typeof block.number!=='bigint')throw Error('payments_finalized_rpc_unavailable')
    for(const token of profile.tokens)await checkTokenRpc(rpc,profile,token,block.number)
  }
}

export async function checkSignerReadiness({sql,config,account},{createClient=getClient}={}) {
  const [identity]=await sql`select current_user as name`
  if(identity.name!=='mpc_payments_signer'||!account)throw Error('payments_signer_unavailable')
  await sql`select id from payment_attempts limit 1`
  await sql`select attempt_id from direct_gas_reservations limit 1`
  const chainIds=[...new Set(config.chains.map(profile=>profile.chainId))]
  const history=await sql`select distinct chain_id,profile_version,token_address,status='confirmed' as refund_only
    from payments where status in ('processing','confirmed') or (status='open' and expires_at>clock_timestamp())`
  const profiles=new Map()
  const key=profile=>`${profile.chainId}:${profile.version}`
  for(const chainId of chainIds) {
    const profile=findChain(config,chainId)
    profiles.set(key(profile),{profile,signing:true,tokens:new Set(profile.tokens)})
  }
  for(const row of history) {
    const profile=findChain(config,row.chain_id,row.profile_version)
    const token=profile&&findToken(profile,row.token_address)
    if(!profile||!token)throw Error('signing_profile_mismatch')
    const check=profiles.get(key(profile))??{profile,signing:false,tokens:new Set()}
    check.signing||=!row.refund_only
    check.tokens.add(token)
    profiles.set(key(profile),check)
  }
  await Promise.all([...profiles.values()].map(async ({profile,signing,tokens})=>{
    const rpc=createClient(profile)
    if(await rpc.getChainId()!==profile.chainId)throw Error('chain_mismatch')
    const finalized=await rpc.getBlock({blockTag:'finalized'})
    if(typeof finalized.number!=='bigint'||!/^0x[0-9a-f]{64}$/i.test(finalized.hash??'')) {
      throw Error('payments_finalized_rpc_unavailable')
    }
    const blockNumber=finalized.number
    if(signing) {
      await requireSigningEnabled(sql,profile.chainId)
      const permitCode=await rpc.getCode({address:profile.permit2,blockNumber})
      if(!permitCode||permitCode==='0x')throw Error('payments_permit2_unavailable')
      await rpc.readContract({address:profile.permit2,abi:permitAbi,functionName:'nonceBitmap',
        args:[profile.relayer,0n],blockNumber})
    }
    await Promise.all([...tokens].map(async token=>{
      const code=await rpc.getCode({address:token.address,blockNumber})
      if(!code||code==='0x')throw Error('payments_token_unavailable')
      await checkTokenRpc(rpc,profile,token,blockNumber)
    }))
    if(signing) {
      const [balance,gasPrice]=await Promise.all([rpc.getBalance({address:profile.relayer,blockNumber}),rpc.getGasPrice()])
      const spending=findChain(config,profile.chainId)
      if(gasPrice<=0n||gasPrice>BigInt(profile.maxGasPrice)||gasPrice>BigInt(spending.maxGasPrice))
        throw Error('payments_direct_gas_price_unavailable')
      const gasCap=BigInt(profile.maxGas)<BigInt(spending.maxGas)?BigInt(profile.maxGas):BigInt(spending.maxGas)
      if(gasCap<50_000n)throw Error('payments_direct_gas_limit_unavailable')
      const fallbackCost=gasCap*gasPrice
      if(balance<fallbackCost)throw Error('payments_direct_relayer_unfunded')
      if(BigInt(spending.dailyDirectGasBudget)<fallbackCost||BigInt(spending.dailyIntegrationGasBudget)<fallbackCost) {
        throw Error('payments_direct_gas_budget_unavailable')
      }
    }
    const checkpoint=await rpc.getBlock({blockNumber})
    if(checkpoint.number!==blockNumber||checkpoint.hash!==finalized.hash)throw Error('payments_finalized_rpc_unavailable')
  }))
  return {ok:true}
}

export async function requestSignature(context,profile,input) {
  if(!context.account&&!developmentKey(profile))throw Error('signer_not_configured')
  return signAttempt(context,input)
}
