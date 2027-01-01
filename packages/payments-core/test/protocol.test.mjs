import assert from 'node:assert/strict'
import { test } from 'vitest'
import { encodeAbiParameters, encodeEventTopics, encodeFunctionData, maxUint256 } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { address, amount, equalSecret, findChain, loadConfig } from '../src/config.mjs'
import { checkSignature, finalizedReceipt, inspectReceipt, matchingTransfer, permitMessage, refundData, tokenAbi } from '../src/evm.mjs'
import { requireDevelopmentSigners, signerAccount } from '../src/signer.mjs'
import { allowsLoginBootstrap } from '../src/bootstrap-login.mjs'
import { paymentsClient } from '../src/client.mjs'

const fixtureKey=generatePrivateKey()
const account=privateKeyToAccount(fixtureKey)
const a='0x'+'12'.repeat(20), b='0x'+'34'.repeat(20), token='0x'+'56'.repeat(20)
test('Permit2 witness signing binds the order, recipient, amount, spender and chain',async()=>{
  const p={id:'b3ff0445-9505-4d37-9921-19dcd1135e9c',chain_id:97,token_address:token,recipient:b,amount:'15'}
  const permit={permit2_address:a,spender:a,payer:account.address,nonce:'51',deadline:'9999999999'}
  const sig=await account.signTypedData(permitMessage(p,permit))
  assert.equal(await checkSignature(p,permit,sig),true)
  for(const changed of [{...p,chain_id:56},{...p,recipient:a},{...p,amount:'14'},{...p,id:'b3ff0445-9505-4d37-9921-19dcd1135e9d'}]) {
    assert.equal(await checkSignature(changed,permit,sig),false)
  }
  assert.equal(await checkSignature(p,{...permit,spender:b},sig),false)
})
test('receipt validation accepts a single exact transfer and rejects duplicate or off-token logs',()=>{
  const log={address:token,logIndex:0,topics:encodeEventTopics({abi:tokenAbi,eventName:'Transfer',args:{from:a,to:b}}),
    data:encodeAbiParameters([{type:'uint256'}],[15n])}
  const expected={token,from:a,to:b,amount:'15'}
  assert.equal(matchingTransfer({status:'success',logs:[log]},expected).logIndex,0)
  assert.equal(matchingTransfer({status:'success',logs:[log,log]},expected),null)
  const extra={...log,logIndex:1,data:encodeAbiParameters([{type:'uint256'}],[1n])}
  assert.equal(matchingTransfer({status:'success',logs:[log,extra]},expected),null)
  assert.equal(matchingTransfer({status:'success',logs:[{...log,address:a}]},expected),null)
  assert.equal(matchingTransfer({status:'reverted',logs:[log]},expected),null)
  assert.equal(refundData(b,'15'),encodeFunctionData({abi:tokenAbi,functionName:'transfer',args:[b,15n]}))
})
test('boundary schemas reject zero address and out-of-range amounts',()=>{
  assert.equal(address.safeParse('0x'+'00'.repeat(20)).success,false)
  assert.equal(amount.safeParse(String(maxUint256+1n)).success,false)
  assert.equal(amount.safeParse(String(maxUint256)).success,true)
})
test('deployment signer must match the configured relayer across profiles',()=>{
  const key = fixtureKey
  const relayer = account.address.toLowerCase()
  const current={chainId:97,version:2,relayer}
  const history={chainId:97,version:1,relayer:a}
  assert.equal(signerAccount({chains:[history,current]},key).address,account.address)
  assert.throws(()=>signerAccount({chains:[current,{...history,chainId:56}]},key), /signer_address_mismatch/)
  assert.throws(()=>signerAccount({chains:[current,{...history,version:3}]},key), /signer_address_mismatch/)
  assert.throws(()=>signerAccount({chains:[current]},'0x0'), /invalid_signer_key/)
  const devKey='0x'+'11'.repeat(32)
  const devRelayer=privateKeyToAccount(devKey).address.toLowerCase()
  assert.throws(()=>signerAccount({chains:[{...current,relayer:devRelayer}]},devKey),/public development key/)
  assert.equal(signerAccount({chains:[{...current,chainId:31337,relayer:devRelayer}]},devKey).address.toLowerCase(),devRelayer)
})
test('development startup requires an enabled matching signer on every active chain',()=>{
  const current={chainId:97,version:2,rpc:'https://rpc.example',relayer:account.address.toLowerCase()}
  const local={...current,chainId:31337,rpc:'http://localhost:8545'}
  const env={PAYMENTS_TESTNET_SIGNING_KEY:fixtureKey,PAYMENTS_LOCAL_SIGNING_KEY:fixtureKey}
  const config={chains:[local,{...current,version:1,relayer:a},current]}
  assert.throws(()=>requireDevelopmentSigners(config,env),/signer_not_configured/)
  const enabled={...env,PAYMENTS_ENABLE_TESTNET_SIGNER:'1'}
  requireDevelopmentSigners(config,enabled)
  assert.throws(()=>requireDevelopmentSigners(config,{...enabled,PAYMENTS_LOCAL_SIGNING_KEY:''}),/signer_not_configured/)
  assert.throws(()=>requireDevelopmentSigners({chains:[{...current,relayer:a}]},enabled),/signer_address_mismatch/)
  assert.throws(()=>requireDevelopmentSigners({chains:[{...current,chainId:56}]},enabled),/signer_not_configured/)
})
test('webhook verification binds the exact event id and rejects changed body and stale timestamps',async()=>{
  const {createHmac,randomUUID}=await import('node:crypto')
  const {verifyPaymentsEvent}=await import('../src/client.mjs')
  const event_id=randomUUID()
  const body=JSON.stringify({event_id,type:'payment.confirmed',payment_id:randomUUID(),order_id:'order',chain_id:97,
    token_address:token,tx_hash:'0x'+'99'.repeat(32),amount:'15'})
  const now=Date.now(), timestamp=String(Math.floor(now/1000)),secret='test-only-event-key'
  const signature=createHmac('sha256',secret).update(timestamp+'.'+body).digest('hex')
  const request={body,timestamp,signature,eventId:event_id,secret,now}
  assert.equal(verifyPaymentsEvent(request).chain_id,97)
  assert.throws(()=>verifyPaymentsEvent({...request,eventId:randomUUID()}))
  assert.throws(()=>verifyPaymentsEvent({...request,body:body.replace('"15"','"16"')}))
  assert.throws(()=>verifyPaymentsEvent({...request,now:now+400000}))
})

test('bearer credentials compare exactly across different lengths',()=>{
  const key='example-'+'a'.repeat(32)
  assert.equal(equalSecret(key,key),true)
  assert.equal(equalSecret(key,key+'x'),false)
  assert.equal(equalSecret(key,'example-'+'b'.repeat(32)),false)
  assert.equal(equalSecret('',key),false)
})

test('finalized receipts reject mismatched transaction identities and removed logs',async()=>{
  const hash='0x'+'55'.repeat(32), blockHash='0x'+'66'.repeat(32)
  const log={transactionHash:hash,blockHash,blockNumber:10n,logIndex:0,removed:false}
  const receipt={transactionHash:hash,blockHash,blockNumber:10n,status:'success',logs:[log]}
  const rpc={getBlock:async()=>({number:10n,hash:blockHash,transactions:[hash]}),getTransactionReceipt:async()=>receipt}
  assert.deepEqual(await finalizedReceipt(rpc,hash),receipt)
  assert.equal(await finalizedReceipt({...rpc,getTransactionReceipt:async()=>({...receipt,status:undefined})},hash),null)
  assert.equal(await finalizedReceipt({...rpc,getTransactionReceipt:async()=>({...receipt,status:'unsupported'})},hash),null)
  assert.equal(await finalizedReceipt({...rpc,getBlock:async()=>({number:10n,hash:blockHash,transactions:[]})},hash),null)
  await assert.rejects(finalizedReceipt(rpc,'0x'+'77'.repeat(32)), /receipt_identity_mismatch/)
  const unknown={...receipt,status:undefined}
  assert.deepEqual(await inspectReceipt({...rpc,getTransactionReceipt:async()=>unknown},hash),
    {status:'inconsistent',pendingReceipt:unknown})
  const inconsistentHead={...rpc,getBlock:async ({blockTag})=>({number:10n,hash:blockTag?hash:blockHash})}
  assert.equal(await finalizedReceipt(inconsistentHead,hash),null)
  await assert.rejects(finalizedReceipt({...rpc,getTransactionReceipt:async()=>({...receipt,logs:[{...log,logIndex:null}]})},hash),
    /receipt_identity_mismatch/)
  for(const client of [inconsistentHead,{...rpc,getBlock:async()=>({number:10n})},
    {...rpc,getBlock:async()=>{throw Error('offline')}}]) {
    assert.deepEqual(await inspectReceipt(client,hash),{status:'unfinalized',pendingReceipt:receipt})
  }
  log.removed=true
  await assert.rejects(finalizedReceipt(rpc,hash), /receipt_identity_mismatch/)
})

test('external payment endpoints require HTTPS and integration routing is unambiguous', () => {
  const service = { id: 'registry', name: 'Registry', apiKey: 'merchant-fixture'.repeat(3), methods: [] }
  const config = {
    widgetOrigin: 'https://dev-widget.globalmpc.tech',
    gatewayOrigin: 'http://gateway.payments-develop.internal:4407',
    chains: [{ chainId: 97, version: 1, permit2: a, relayer: b, rpc: 'https://rpc.invalid',
      maxGas: '100000', maxGasPrice: '1000000000', tokens: [] }],
    services: [service],
  }
  const parse = override => loadConfig(JSON.stringify({ ...config, ...override }))
  assert.equal(parse().gatewayOrigin, config.gatewayOrigin)
  const higher={...config.chains[0],version:2}
  assert.equal(findChain(parse({chains:[config.chains[0],higher]}),97).version,2)
  assert.equal(findChain(parse({chains:[config.chains[0],{...higher,active:false}]}),97).version,1)
  assert.throws(()=>parse({chains:[{...higher,active:false}]}),/Missing active Payments chain profile/)
  const duplicated={address:'0x'+'ab'.repeat(20),symbol:'MPC',decimals:18}
  assert.throws(()=>parse({chains:[{...higher,tokens:[duplicated,{...duplicated,address:'0x'+'AB'.repeat(20),decimals:6}]}]}),
    /Duplicate Payments profile token/)
  const historical=parse({chains:[{...config.chains[0],active:true},higher]})
  assert.equal(findChain(historical,97).version,1)
  assert.equal(findChain(historical,97,2).version,2)
  assert.throws(()=>parse({chains:[{...config.chains[0],active:true},{...higher,active:true}]}),
    /Duplicate active Payments chain profile/)
  assert.throws(() => parse({ chains: [{ ...config.chains[0], rpc: 'http://rpc.invalid' }] }))
  assert.throws(() => parse({ chains: [{ ...config.chains[0], rpc: 'invalid' }] }), { name: 'ZodError' })
  assert.throws(() => parse({ services: [service, { ...service, apiKey: 'different-fixture'.repeat(3) }] }), /Duplicate Payments integration ID/)
  assert.throws(() => parse({ services: [service, { ...service, id: 'other' }] }), /Duplicate Payments integration credential/)
  const method={chainId:97,token:'0x'+'ab'.repeat(20)}
  assert.throws(()=>parse({services:[{...service,methods:[method,{...method,token:'0x'+'AB'.repeat(20)}]}]}),
    /Duplicate Payments integration method/)
  const webhookConfig = { webhookUrl: 'https://webhook.invalid', webhookSecret: 'webhook-fixture'.repeat(3) }
  assert.throws(() => parse({ services: [
    { ...service, ...webhookConfig },
    { ...service, ...webhookConfig, id: 'other', apiKey: 'different-fixture'.repeat(3) },
  ] }), /Duplicate Payments webhook secret/)
})

test('payments client preserves HTTP status for non-JSON gateway failures',async()=>{
  const client=paymentsClient({baseUrl:'https://gateway.example',apiKey:'fixture',
    fetcher:async()=>new Response('<h1>Service unavailable</h1>',{status:503})})
  await assert.rejects(client.getPayment('b3ff0445-9505-4d37-9921-19dcd1135e9c'),
    {message:'payments_request_failed',status:503})
})

test('refund cancellation uses the merchant route and preserves delivery conflicts',async()=>{
  const id='b3ff0445-9505-4d37-9921-19dcd1135e9c'
  const client=paymentsClient({baseUrl:'https://gateway.example',apiKey:'fixture',fetcher:async(url,options)=>{
    assert.equal(url.pathname,'/v1/refunds/'+id+'/cancellations')
    assert.equal(options.method,'POST')
    assert.equal(options.body,'{}')
    return options.headers['Idempotency-Key']==='cancel'
      ?Response.json({status:'canceled'}):Response.json({code:'refund_already_prepared'},{status:409})
  }})
  assert.equal((await client.cancelRefund(id,'cancel')).status,'canceled')
  await assert.rejects(client.cancelRefund(id,'delivered'),{status:409,code:'refund_already_prepared'})
})

test('login bootstrap follows ordered pgAudit exclusions and rejects unknown classes', () => {
  for (const value of [null, 'none', 'ddl,write', 'ALL, -ROLE', 'role,-all,read']) {
    assert.equal(allowsLoginBootstrap(value), true, String(value))
  }
  for (const value of ['role', 'all', '-role,all', 'all,-role,role', 'role,none', 'unknown,-role', '-unknown']) {
    assert.equal(allowsLoginBootstrap(value), false, value)
  }
})
