import { createLogin } from '../src/bootstrap-login.mjs'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { verifyPaymentsEvent } from '../src/client.mjs'
import { randomBytes, randomUUID } from 'node:crypto'
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts'
import { createWalletClient, encodeFunctionData, http, keccak256, parseAbi, toHex } from 'viem'
import { db, digest, envelope, seedConfig } from '../src/config.mjs'
import { getClient, tokenAbi } from '../src/evm.mjs'
import { checkDeploymentTokens, checkSignerReadiness, requestSignature } from '../src/signer.mjs'
import { buildGateway } from '../../../apps/payments-gateway/src/server.mjs'
import { buildRelayer } from '../../../apps/payments-relayer/src/worker.mjs'

const permit2='0x000000000022d473030f116ddee9f6b43ac78ba3'
const wbnb='0xae13d989dac2f0debff460ac112a837c89baa7cd'
const rpcUrl=process.env.PAYMENTS_TEST_RPC
const run=Boolean(rpcUrl&&process.env.PAYMENTS_TEST_DATABASE_URL&&process.env.PAYMENTS_TEST_WBNB_CODE&&process.env.PAYMENTS_TEST_PERMIT2_CODE)
test('connect, approve, submit Permit2 payment, confirm once, refund, preserve tenant and chain', {skip:!run},async t=>{
  assert.ok(['localhost','127.0.0.1'].includes(new URL(rpcUrl).hostname))
  const privateKey=generatePrivateKey()
  process.env.PAYMENTS_LOCAL_SIGNING_KEY=privateKey
  process.env.PAYMENTS_ENCRYPTION_KEY=randomBytes(32).toString('hex')
  process.env.DATABASE_URL=process.env.PAYMENTS_TEST_DATABASE_URL
  const relayer=privateKeyToAccount(privateKey), payer=privateKeyToAccount(generatePrivateKey()), recipient=privateKeyToAccount(generatePrivateKey())
  const profile={chainId:31337,version:1,rpc:rpcUrl,permit2,relayer:relayer.address.toLowerCase(),maxGas:'500000',
    maxGasPrice:'10000000000',dailyDirectGasBudget:'10000000000000000',dailyIntegrationGasBudget:'2000000000000000',tokens:[{address:wbnb,symbol:'WBNB',decimals:18}]}
  const apiKey=randomBytes(32).toString('hex'), outsider=randomBytes(32).toString('hex'), writeOnly=randomBytes(32).toString('hex')
  const config={widgetOrigin:'http://127.0.0.1:4408',gatewayOrigin:'http://127.0.0.1:4407',chains:[profile],services:[
    {id:'registry',credentials:[{apiKey,scopes:['payments:read','payments:write','refunds:read','refunds:write','refunds:checkout']},
      {apiKey:writeOnly,scopes:['payments:write']}],methods:[{chainId:31337,token:wbnb}],name:'Registry'},
    {id:'other',apiKey:outsider,methods:[],name:'Other'},
  ]}
  const rpc=getClient(profile)
  assert.equal(await rpc.getChainId(),31337)
  assert.equal(await rpc.getBlockNumber(),0n)
  const sql=db()
  t.after(()=>sql.end())
  const runtimeUrl=process.env.PAYMENTS_TEST_RUNTIME_DATABASE_URL
  const signerUrl=process.env.PAYMENTS_TEST_SIGNER_DATABASE_URL
  const runtime=runtimeUrl?db(runtimeUrl):sql
  const signer=signerUrl?db(signerUrl):sql
  if(runtimeUrl) {
    t.after(()=>runtime.end())
    t.after(()=>signer.end())
    for(const [connection,canInsert] of [[runtime,false],[signer,true]]) {
      const [role]=await connection`select rolsuper,rolbypassrls,
        has_table_privilege(current_user,'direct_gas_reservations','insert') can_insert,
        has_table_privilege(current_user,'direct_gas_reservations','update') can_update
        from pg_roles where rolname=current_user`
      assert.deepEqual({...role},{rolsuper:false,rolbypassrls:false,can_insert:canInsert,can_update:false})
    }
    await assert.rejects(runtime`update direct_gas_reservations set max_cost=1 where false`,{code:'42501'})
    await assert.rejects(signer`update payments set status='confirmed' where false`,{code:'42501'})
    await assert.rejects(runtime`insert into payments_signing_pauses(chain_id) values(31337)`,{code:'42501'})
    await assert.rejects(runtime`delete from payments_signing_pauses where false`,{code:'42501'})
    await assert.rejects(runtime`update payment_method_pauses set chain_id=31337 where false`,{code:'42501'})
    await assert.rejects(signer`truncate direct_gas_reservations`,{code:'42501'})
    await assert.rejects(checkSignerReadiness({sql:signer,config,account:relayer}),/payments_permit2_unavailable/)
    await assert.rejects(checkSignerReadiness({sql:runtime,config,account:relayer}),/payments_signer_unavailable/)
  } else {
    const migrations=new URL('../db/',import.meta.url)
    for(const filename of readdirSync(migrations).filter(name=>/^\d+-.+\.sql$/.test(name)).sort()) {
      await sql.unsafe(readFileSync(new URL(filename,migrations),'utf8')).simple()
    }
  }
  const migration=new URL('../src/migrate.mjs',import.meta.url)
  function migrateEnv(configuration) {
    const administrator=new URL(process.env.PAYMENTS_TEST_DATABASE_URL)
    const signerDsn=new URL(signerUrl)
    return {...process.env,DATABASE_URL:runtimeUrl,PAYMENTS_DB_HOST:administrator.hostname,
      PAYMENTS_DB_ADMIN_USER:decodeURIComponent(administrator.username),
      PAYMENTS_DB_ADMIN_PASSWORD:decodeURIComponent(administrator.password),
      PAYMENTS_SIGNER_DATABASE_PASSWORD:decodeURIComponent(signerDsn.password),
      PAYMENTS_CONFIG_JSON:JSON.stringify(configuration)}
  }
  const bootstrapConfig={...config,services:[config.services[0],{...config.services[1],methods:[{chainId:31337,token:wbnb}]}]}
  if(runtimeUrl)execFileSync(process.execPath,[decodeURIComponent(migration.pathname)],{env:migrateEnv(bootstrapConfig)})
  await seedConfig(runtime,runtimeUrl?bootstrapConfig:config)
  if(runtimeUrl) {
    execFileSync(process.execPath,[decodeURIComponent(migration.pathname)],{env:migrateEnv(config)})
    const [firstRollout]=await sql`select count(*) total from payment_method_deploy_pauses`
    assert.equal(Number(firstRollout.total),2)
    const resumedEnv={...migrateEnv(config),PAYMENTS_ROLLOUT_ID:'resumed-deployment'}
    execFileSync(process.execPath,[decodeURIComponent(migration.pathname)],{env:resumedEnv})
    assert.throws(()=>execFileSync(process.execPath,[decodeURIComponent(migration.pathname),'--promote'],{env:migrateEnv(config)}),
      error=>error.status===1&&error.stderr.toString().includes('payments_rollout_not_staged'))
    execFileSync(process.execPath,[decodeURIComponent(migration.pathname),'--promote'],{env:resumedEnv})
    const [activated]=await sql`select count(*) total from payment_method_deploy_pauses`
    assert.equal(Number(activated.total),0)
  }
  for(const [address,code] of [[permit2,process.env.PAYMENTS_TEST_PERMIT2_CODE],[wbnb,process.env.PAYMENTS_TEST_WBNB_CODE]]) {
    await rpc.request({method:'anvil_setCode',params:[address,readFileSync(code,'utf8').trim()]})
  }
  // Installing runtime bytecode bypasses the WBNB constructor that initializes decimals.
  await rpc.request({method:'anvil_setStorageAt',params:[wbnb,toHex(2n,{size:32}),toHex(18n,{size:32})]})
  for(const a of [payer,recipient,relayer]) await rpc.request({method:'anvil_setBalance',params:[a.address,toHex(10n**19n)]})
  const wallet=account=>createWalletClient({account,chain:rpc.chain,transport:http(rpcUrl)})
  const deposit=await wallet(payer).writeContract({address:wbnb,abi:parseAbi(['function deposit() payable']),functionName:'deposit',value:10n**17n})
  assert.equal((await rpc.waitForTransactionReceipt({hash:deposit})).status,'success')
  if(runtimeUrl) {
    await rpc.request({method:'anvil_mine',params:['0x50']})
    assert.deepEqual(await checkSignerReadiness({sql:signer,config,account:relayer}),{ok:true})
    const relayerReadiness=new URL('../../../apps/payments-relayer/src/check-signer.mjs',import.meta.url)
    const readiness=execFileSync(process.execPath,[decodeURIComponent(relayerReadiness.pathname)],{env:{
      ...process.env,DATABASE_URL:runtimeUrl,PAYMENTS_CONFIG_JSON:JSON.stringify(config),
      PAYMENTS_SIGNER_PRIVATE_KEY:privateKey,PAYMENTS_SIGNER_DATABASE_PASSWORD:decodeURIComponent(new URL(signerUrl).password),
    }})
    assert.match(readiness.toString(),/Payments signer readiness check passed/)

    const wrongDecimals={...config,chains:[{...profile,tokens:[{...profile.tokens[0],decimals:6}]}]}
    await assert.rejects(checkDeploymentTokens(wrongDecimals),/payments_token_decimals_mismatch/)
    const retired={...profile,active:false,version:2,rpc:'http://127.0.0.1:1'}
    await checkDeploymentTokens({...config,chains:[profile,retired]})
    await assert.rejects(checkSignerReadiness({sql:signer,config:wrongDecimals,account:relayer}),/payments_token_decimals_mismatch/)
    const noLogs={createClient:()=>({...rpc,getLogs:async()=>{throw Error('filtered logs unavailable')}})}
    await assert.rejects(checkDeploymentTokens(config,noLogs),/filtered logs unavailable/)
    await assert.rejects(checkSignerReadiness({sql:signer,config,account:relayer},noLogs),/filtered logs unavailable/)
    const unfunded={createClient:()=>({...rpc,getBalance:async()=>0n})}
    await assert.rejects(checkSignerReadiness({sql:signer,config,account:relayer},unfunded),/payments_direct_relayer_unfunded/)
    const gasPrice=await rpc.getGasPrice()
    const fundedForSimpleTransfer={createClient:()=>({...rpc,getBalance:async()=>21_000n*gasPrice})}
    await assert.rejects(checkSignerReadiness({sql:signer,config,account:relayer},fundedForSimpleTransfer),
      /payments_direct_relayer_unfunded/)
    for(const budget of ['dailyDirectGasBudget','dailyIntegrationGasBudget']) {
      const underBudget={...config,chains:[{...profile,[budget]:String(21_000n*gasPrice)}]}
      await assert.rejects(checkSignerReadiness({sql:signer,config:underBudget,account:relayer}),
        /payments_direct_gas_budget_unavailable/)
    }
    await assert.rejects(checkSignerReadiness({sql:signer,config:{...config,chains:[{...profile,maxGas:'1'}]},account:relayer}),
      /payments_direct_gas_limit_unavailable/)
    const sponsoredReady={...config,chains:[{...profile,megaFuel:'https://sponsor.example'}]}
    await assert.rejects(checkSignerReadiness({sql:signer,config:sponsoredReady,account:relayer},unfunded),/payments_direct_relayer_unfunded/)
  }
  const box=envelope()
  const app=await buildGateway({sql:runtime,config,box,sessionKey:randomBytes(32).toString('hex')})
  t.after(()=>app.close())
  const sign=(context,profile,input)=>requestSignature({...context,sql:signer},profile,input)
  const worker=buildRelayer({sql:runtime,config,box},{sign})
  const request=async(method,url,token,payload,expected=200,key=randomUUID())=>{
    const response=await app.inject({method,url,headers:{authorization:'Bearer '+token,'idempotency-key':key},payload})
    assert.equal(response.statusCode,expected,response.body)
    return response.json()
  }
  const newPayment={order_id:'local-order',description:'Anchoring',chain_id:31337,token_address:wbnb,
    recipient_address:recipient.address,amount:'7000000000000000'}
  await request('POST','/v1/payments',apiKey,{...newPayment,description:'invalid\0description'},400)
  await sql`insert into payment_method_deploy_pauses values ('registry',31337,${wbnb})`
  const deploying=await request('POST','/v1/payments',apiKey,newPayment,503,'pay-1')
  assert.equal(deploying.code,'temporarily_unavailable')
  await sql`delete from payment_method_deploy_pauses where integration_id='registry' and chain_id=31337 and token_address=${wbnb}`
  const payment=await request('POST','/v1/payments',apiKey,newPayment,201,'pay-1')
  await sql`update integration_order_quota set requests=120,window_minute=window_minute+1
    where integration_id='registry'`
  const repeat=await request('POST','/v1/payments',apiKey,newPayment,200,'pay-1')
  const orderLimit=await request('POST','/v1/payments',apiKey,{...newPayment,order_id:'rate-limited'},429)
  assert.equal(orderLimit.code,'payment_order_rate_limit')
  await sql`delete from integration_order_quota where integration_id='registry'`
  assert.equal(payment.payment_id,repeat.payment_id)
  await assert.rejects(runtime`update payments set integration_id='other' where id=${payment.payment_id}`,{code:'23514'})
  await sql`insert into payment_method_pauses values ('registry',31337,${wbnb})`
  assert.equal((await request('POST','/v1/payments',apiKey,{...newPayment,order_id:'paused-method'},422)).code,'payment_method_not_supported')
  assert.equal((await request('POST','/v1/payments',apiKey,newPayment,200,'pay-1')).payment_id,payment.payment_id)
  await sql`delete from payment_method_pauses where integration_id='registry'`
  await request('POST','/v1/payments',apiKey,{...newPayment,amount:'1'},409,'pay-1')
  await request('POST','/v1/payments',apiKey,{...newPayment,chain_id:97},422)
  await request('GET','/v1/payments/'+payment.payment_id,outsider,undefined,404)
  await request('GET','/v1/payments?order_id=abc%00def',apiKey,undefined,400)
  const unavailableChain=await request('POST','/v1/payments',outsider,{...newPayment,order_id:'unavailable-chain'},422)
  assert.equal(unavailableChain.code,'chain_not_supported')
  const unavailableToken=await request('POST','/v1/payments',apiKey,{...newPayment,order_id:'unavailable-token',token_address:permit2},422)
  assert.equal(unavailableToken.code,'payment_method_not_supported')
  const paymentPath='/v1/payments/'+payment.payment_id
  const session=await request('POST',paymentPath+'/checkout-sessions',apiKey,{},201,'session-chain')
  assert.equal(session.chain_id,31337)
  assert.deepEqual(await request('POST',paymentPath+'/checkout-sessions',apiKey,{},200,'session-chain'),session)
  const token=new URL(session.checkout_url).hash.slice(1), path='/v1/checkout-sessions/'+session.checkout_session_id
  const paymentView=await request('GET',path,token)
  assert.equal(paymentView.chain_id,31337)
  const [checkoutExpiry]=await sql`select least(s.expires_at,p.expires_at) as expires_at
    from checkout_sessions s join payments p on p.id=s.payment_id where s.id=${session.checkout_session_id}`
  assert.equal(paymentView.expires_at,checkoutExpiry.expires_at.toISOString())
  const checkAllowance=async(sessionPath,sessionToken,approvalTxHash)=>{
    const pending=await request('POST',sessionPath+'/allowance-checks',sessionToken,{
      payer_address:payer.address,...(approvalTxHash?{approval_tx_hash:approvalTxHash}:{}),
    },202)
    assert.equal(pending.status,'queued')
    await worker.tick()
    const checked=await request('GET',sessionPath+'/allowance-checks/'+pending.check_id,sessionToken)
    assert.equal(checked.status,'complete')
    return checked
  }
  const beforeApproval=await checkAllowance(path,token)
  assert.equal(beforeApproval.allowance,'0')
  assert.equal(beforeApproval.chain_id,31337)
  assert.equal(beforeApproval.approval_required,true)
  await request('POST',path+'/permit-requests',token,{payer_address:payer.address},409)
  await request('POST',path+'/approval-requests',token,{payer_address:payer.address,chain_id:56},400)
  const approval=await request('POST',path+'/approval-requests',token,{payer_address:payer.address})
  assert.equal(approval.transaction.chainId,'0x7a69')
  assert.equal(approval.transaction.to,wbnb)
  assert.equal(approval.transaction.from,payer.address.toLowerCase())
  assert.equal(approval.transaction.data,encodeFunctionData({abi:tokenAbi,functionName:'approve',args:[permit2,BigInt(payment.amount)]}))
  const approved=await wallet(payer).sendTransaction({to:approval.transaction.to,data:approval.transaction.data,value:BigInt(approval.transaction.value)})
  assert.equal((await rpc.waitForTransactionReceipt({hash:approved})).status,'success')
  const unfinalizedApproval=await checkAllowance(path,token,approved)
  assert.equal(unfinalizedApproval.approval_required,true)
  assert.equal(unfinalizedApproval.approval_status,'pending')
  assert.equal(unfinalizedApproval.approval_tx_hash,approved)
  const cachedAllowance=await request('POST',path+'/allowance-checks',token,{
    payer_address:payer.address,approval_tx_hash:approved,
  })
  assert.equal(cachedAllowance.check_id,unfinalizedApproval.check_id)
  assert.equal(cachedAllowance.approval_tx_hash,approved)
  const hashlessApproval=await checkAllowance(path,token)
  assert.equal(hashlessApproval.approval_required,true)
  assert.equal(hashlessApproval.approval_tx_hash,null)
  assert.notEqual(hashlessApproval.check_id,unfinalizedApproval.check_id)
  await request('GET',path+'/allowance-checks/'+unfinalizedApproval.check_id,token,undefined,404)
  await rpc.request({method:'anvil_mine',params:['0x50']})
  await sql`update checkout_chain_checks set observed_at=now()-interval '10 seconds' where session_id=${session.checkout_session_id}`
  const afterApproval=await checkAllowance(path,token,approved)
  assert.equal(afterApproval.allowance,payment.amount)
  assert.equal(afterApproval.approval_required,false)
  assert.equal((await request('POST',path+'/approval-requests',token,{payer_address:payer.address})).transaction,null)
  const [shortSession]=await sql`update checkout_sessions set expires_at=now()+interval '2 minutes'
    where id=${session.checkout_session_id} returning expires_at`
  // An observation can expire while issuance waits for the payment row.
  let pendingPermit
  await sql.begin(async tx=>{
    await tx`select id from payments where id=${payment.payment_id} for update`
    pendingPermit=app.inject({method:'POST',url:path+'/permit-requests',payload:{payer_address:payer.address},
      headers:{authorization:'Bearer '+token,'idempotency-key':'permit-after-lock'}}).then(response=>response)
    for(let i=0;i<120;i++) {
      const [blocked]=await tx`select 1 from pg_stat_activity where pg_backend_pid()=any(pg_blocking_pids(pid)) limit 1`
      if(blocked)break
      assert.ok(i<119,'permit issuance did not wait for the payment lock')
      await new Promise(resolve=>setTimeout(resolve,25))
    }
    await tx`update checkout_chain_checks set observed_at=clock_timestamp()-interval '30 seconds'
      where session_id=${session.checkout_session_id} and kind='allowance'`
  })
  const stalePermit=await pendingPermit
  assert.equal(stalePermit.statusCode,409)
  assert.equal(stalePermit.json().code,'allowance_check_required')
  await checkAllowance(path,token,approved)
  const prepared=await request('POST',path+'/permit-requests',token,{payer_address:payer.address},201,'permit-after-lock')
  assert.equal(Number(prepared.typed_data.message.deadline),Math.floor(shortSession.expires_at.getTime()/1000))
  const provider={async request({method,params}){
    assert.equal(method,'eth_signTypedData_v4')
    assert.equal(params[0],payer.address)
    const payload=JSON.parse(params[1])
    assert.deepEqual(payload.types.EIP712Domain.map(field=>field.name),['name','chainId','verifyingContract'])
    return payer.signTypedData(payload)
  }}
  const signature=await provider.request({method:'eth_signTypedData_v4',params:[payer.address,JSON.stringify(prepared.typed_data)]})
  const submission={permit_request_id:prepared.permit_request_id,signature}
  await request('POST',path+'/payment-attempts',token,{...submission,signature:'0x'+'00'.repeat(65)},422,'invalid-signature')
  const admissionLock='settlement-admission:31337:'+relayer.address.toLowerCase()
  const shortDeadline=Math.floor(Date.now()/1000)+4
  const shortSignature=await payer.signTypedData({...prepared.typed_data,
    message:{...prepared.typed_data.message,deadline:String(shortDeadline)}})
  await sql`update permit_requests set deadline=${shortDeadline} where id=${prepared.permit_request_id}`
  let pendingAdmission
  await sql.begin(async tx=>{
    await tx`select pg_advisory_xact_lock(hashtextextended(${admissionLock},0))`
    pendingAdmission=app.inject({method:'POST',url:path+'/payment-attempts',
      headers:{authorization:'Bearer '+token,'idempotency-key':'expired-admission'},
      payload:{...submission,signature:shortSignature}})
    let waiting=false
    while(!waiting&&Date.now()<shortDeadline*1000) {
      const [lock]=await tx`select exists(select 1 from pg_locks where locktype='advisory' and not granted
        and database=(select oid from pg_database where datname=current_database())) as waiting`
      waiting=lock.waiting
      if(!waiting)await new Promise(resolve=>setTimeout(resolve,25))
    }
    assert.ok(waiting,'attempt must reach the held admission lock before expiring')
    await new Promise(resolve=>setTimeout(resolve,Math.max(0,shortDeadline*1000-Date.now()+25)))
  })
  const expiredAdmission=await pendingAdmission
  assert.equal(expiredAdmission.statusCode,409)
  assert.equal(expiredAdmission.json().code,'permit_expired')
  const [stillOpen]=await sql`select status from payments where id=${payment.payment_id}`
  assert.equal(stillOpen.status,'open')
  await sql`update permit_requests set deadline=${String(prepared.typed_data.message.deadline)} where id=${prepared.permit_request_id}`
  const duplicateAttempts=await Promise.all([0,1].map(()=>app.inject({method:'POST',url:path+'/payment-attempts',
    headers:{authorization:'Bearer '+token,'idempotency-key':'submit-1'},payload:submission})))
  assert.deepEqual(duplicateAttempts.map(response=>response.statusCode).sort(),[200,201])
  const [verificationBudget]=await sql`select signature_checks from checkout_sessions where id=${session.checkout_session_id}`
  assert.equal(verificationBudget.signature_checks,2)
  await sql`update checkout_sessions set signature_checks=60 where id=${session.checkout_session_id}`
  await request('POST',path+'/payment-attempts',token,submission,200,'submit-1')
  for(const state of ['submission_unknown','reconciling']) {
    await sql`update payment_attempts set status=${state} where payment_id=${payment.payment_id}`
    assert.equal((await request('POST',path+'/payment-attempts',token,submission,200,'submit-1')).status,'processing')
  }
  await sql`update payment_attempts set status='reserved' where payment_id=${payment.payment_id}`
  let firstSigned
  const uncertainSigner=buildRelayer({sql:runtime,config,box},{sign:async(...args)=>{
    firstSigned=await sign(...args)
    throw Error('simulated_signing_response_loss')
  }})
  await uncertainSigner.tick()
  const [signingAttempt]=await sql`select id,relayer_nonce,lease_generation from payment_attempts where payment_id=${payment.payment_id}`
  const [reservedGas]=await sql`select relayer_nonce from direct_gas_reservations where attempt_id=${signingAttempt.id}`
  assert.ok(signingAttempt.relayer_nonce!==null)
  assert.equal(reservedGas.relayer_nonce,signingAttempt.relayer_nonce)
  await sql`update payment_attempts set lease_until=now()+interval '90 seconds' where id=${signingAttempt.id}`
  const retrySigning={attemptId:signingAttempt.id,generation:signingAttempt.lease_generation,mode:'direct'}
  await sql`insert into payments_signing_pauses(chain_id) values(31337)`
  if(runtimeUrl)await assert.rejects(checkSignerReadiness({sql:signer,config,account:relayer}),/payments_signing_paused/)
  await assert.rejects(sign({sql:runtime,config,box},profile,retrySigning),/payments_signing_paused/)
  await assert.rejects(sign({sql:runtime,config,box},profile,{...retrySigning,mode:'sponsored'}),/payments_signing_paused/)
  await sql`delete from payments_signing_pauses where chain_id=31337`
  config.chains.push({...profile,version:2,maxGas:'1'})
  await assert.rejects(sign({sql:runtime,config,box},profile,retrySigning),/gas_limit_exceeded/)
  config.chains.pop()
  const sameDay=await sign({sql:runtime,config,box},profile,retrySigning)
  assert.equal(sameDay,firstSigned)
  await sql`update direct_gas_reservations
    set budget_date=(now() at time zone 'UTC')::date-1 where attempt_id=${signingAttempt.id}`
  await sql`update payment_attempts set next_check=now(),lease_until=null where id=${signingAttempt.id}`
  await worker.tick()
  await rpc.request({method:'anvil_mine',params:['0x50']})
  await sql`update payment_attempts set next_check=now()`
  await worker.tick()
  const paid=await request('GET',paymentPath,apiKey)
  assert.equal(paid.status,'confirmed')
  const writeReplay=await request('POST','/v1/payments',writeOnly,newPayment,201,'write-only-replay')
  assert.equal(writeReplay.payment_id,paid.payment_id)
  assert.ok(!('payer_address' in writeReplay)&&!('confirmed_at' in writeReplay))
  await request('GET',paymentPath,writeOnly,undefined,403)
  const [initialEvents]=await sql`select count(*) count from outbox_events where event_type='payment.confirmed'`
  assert.equal(Number(initialEvents.count),1)
  const concurrent=await Promise.all([randomUUID(),randomUUID()].map(key=>app.inject({
    method:'POST',url:paymentPath+'/refunds',headers:{authorization:'Bearer '+apiKey,'idempotency-key':key},
    payload:{amount:'4000000000000000',reason:'concurrent check'},
  })))
  assert.deepEqual(concurrent.map(response=>response.statusCode).sort(),[201,409])
  const concurrentWinner=concurrent.find(response=>response.statusCode===201).json()
  await request('POST','/v1/refunds/'+concurrentWinner.refund_id+'/cancellations',apiKey,{})
  const undelivered=await request('POST',paymentPath+'/refunds',apiKey,{amount:'1000',reason:'undelivered'},201)
  const undeliveredSession=await request('POST','/v1/refunds/'+undelivered.refund_id+'/checkout-sessions',apiKey,{},201)
  const undeliveredToken=new URL(undeliveredSession.checkout_url).hash.slice(1)
  const undeliveredPath='/v1/refund-checkout-sessions/'+undeliveredSession.checkout_session_id
  const undeliveredModel=await request('GET',undeliveredPath,undeliveredToken)
  const undeliveredProof=await recipient.signMessage({message:undeliveredModel.wallet_challenge})
  await request('POST',undeliveredPath+'/transaction-requests',undeliveredToken,{
    wallet:recipient.address,wallet_proof:undeliveredProof,
  },202)
  await worker.tick()
  const undeliveredHash='0x'+'9b'.repeat(32)
  const undeliveredAssociation=await recipient.signMessage({
    message:undeliveredModel.wallet_association_challenge+'\nTransaction hash: '+undeliveredHash,
  })
  const blockedAssociation=await request('POST',undeliveredPath+'/transaction-candidates',undeliveredToken,
    {tx_hash:undeliveredHash,wallet_proof:undeliveredAssociation},409)
  assert.equal(blockedAssociation.code,'refund_not_delivered')
  const [undeliveredNonce]=await sql`select expected_nonce from refunds where id=${undelivered.refund_id}`
  const unrelated=await wallet(recipient).sendTransaction({
    to:recipient.address,value:0n,nonce:Number(undeliveredNonce.expected_nonce),
  })
  assert.equal((await rpc.waitForTransactionReceipt({hash:unrelated})).status,'success')
  await rpc.request({method:'anvil_mine',params:['0x50']})
  await sql`update checkout_chain_checks set observed_at=now()-interval '10 seconds'
    where session_id=${undeliveredSession.checkout_session_id}`
  await request('POST',undeliveredPath+'/transaction-requests',undeliveredToken,{
    wallet:recipient.address,wallet_proof:undeliveredProof,
  },202)
  await worker.tick()
  const [refreshedNonce]=await sql`select expected_nonce,first_delivered_at from refunds where id=${undelivered.refund_id}`
  assert.equal(BigInt(refreshedNonce.expected_nonce),BigInt(undeliveredNonce.expected_nonce)+1n)
  assert.equal(refreshedNonce.first_delivered_at,null)
  await sql`update refunds set prepared_at=now()-interval '21 minutes' where id=${undelivered.refund_id}`
  await worker.tick()
  assert.equal((await request('GET','/v1/refunds/'+undelivered.refund_id,apiKey)).status,'requested')
  const cancelled=await request('POST','/v1/refunds/'+undelivered.refund_id+'/cancellations',apiKey,{})
  assert.equal(cancelled.status,'canceled')
  const refundInput={amount:'3000000000000000',reason:'requested'}
  const refund=await request('POST',paymentPath+'/refunds',apiKey,refundInput,201,'refund-quota-replay')
  await sql`update integration_refund_quota set requests=60,window_minute=window_minute+1 where integration_id='registry'`
  assert.equal((await request('POST',paymentPath+'/refunds',apiKey,refundInput,200,'refund-quota-replay')).refund_id,refund.refund_id)
  assert.equal((await request('POST',paymentPath+'/refunds',apiKey,{amount:'1',reason:'too many requests'},429)).code,'refund_creation_rate_limit')
  await sql`delete from integration_refund_quota where integration_id='registry'`
  await request('POST',paymentPath+'/refunds',apiKey,{amount:'5000000000000000',reason:'over limit'},409)
  const rsession=await request('POST','/v1/refunds/'+refund.refund_id+'/checkout-sessions',apiKey,{},201,'rsession-chain')
  assert.equal(rsession.chain_id,31337)
  assert.deepEqual(await request('POST','/v1/refunds/'+refund.refund_id+'/checkout-sessions',apiKey,{},200,'rsession-chain'),rsession)
  const refundToken=new URL(rsession.checkout_url).hash.slice(1), refundPath='/v1/refund-checkout-sessions/'+rsession.checkout_session_id
  await request('POST',refundPath+'/transaction-requests',refundToken,{wallet:payer.address},422)
  await request('POST',refundPath+'/transaction-requests',refundToken,{wallet:recipient.address},422)
  const refundModel=await request('GET',refundPath,refundToken)
  const wrongProof=await payer.signMessage({message:refundModel.wallet_challenge})
  await request('POST',refundPath+'/transaction-requests',refundToken,{wallet:recipient.address,wallet_proof:wrongProof},422)
  const walletProof=await recipient.signMessage({message:refundModel.wallet_challenge})
  const proofBody={wallet:recipient.address,wallet_proof:walletProof}
  const expiringRefundSession=await request('POST','/v1/refunds/'+refund.refund_id+'/checkout-sessions',apiKey,{},201)
  const expiringRefundPath='/v1/refund-checkout-sessions/'+expiringRefundSession.checkout_session_id
  const expiringRefundToken=new URL(expiringRefundSession.checkout_url).hash.slice(1)
  const expiringRefundModel=await request('GET',expiringRefundPath,expiringRefundToken)
  await request('POST',expiringRefundPath+'/transaction-requests',expiringRefundToken,{
    wallet:recipient.address,wallet_proof:await recipient.signMessage({message:expiringRefundModel.wallet_challenge}),
  },202)
  const expiringPreparation=buildRelayer({sql:runtime,config,box},{getRpc:()=>({
    ...rpc,getCode:async options=>{
      await sql`update checkout_sessions set expires_at=clock_timestamp() where id=${expiringRefundSession.checkout_session_id}`
      return rpc.getCode(options)
    },
  })})
  await expiringPreparation.processChainChecks()
  const [unreserved]=await sql`select status,expected_nonce from refunds where id=${refund.refund_id}`
  assert.deepEqual({...unreserved},{status:'requested',expected_nonce:null})
  await request('POST',refundPath+'/transaction-requests',refundToken,proofBody,202)
  const returnsFalse=buildRelayer({sql:runtime,config,box},{getRpc:()=>({
    ...rpc,call:async()=>({data:toHex(0n,{size:32})}),
  })})
  await returnsFalse.processChainChecks()
  assert.equal((await request('POST',refundPath+'/transaction-requests',refundToken,proofBody,422)).code,
    'refund_transfer_unavailable')
  await sql`update checkout_chain_checks set observed_at=now()-interval '10 seconds' where session_id=${rsession.checkout_session_id}`
  await rpc.request({method:'anvil_setBalance',params:[recipient.address,'0x1']})
  const refundCheck=await request('POST',refundPath+'/transaction-requests',refundToken,proofBody,202)
  assert.equal(refundCheck.status,'checking')
  await worker.tick()
  assert.equal((await request('POST',refundPath+'/transaction-requests',refundToken,proofBody,422)).code,'refund_source_unfunded')
  const [unfunded]=await sql`select expected_nonce,first_delivered_at from refunds where id=${refund.refund_id}`
  assert.deepEqual({...unfunded},{expected_nonce:null,first_delivered_at:null})
  await rpc.request({method:'anvil_setBalance',params:[recipient.address,toHex(10n**19n)]})
  await sql`update checkout_chain_checks set observed_at=now()-interval '10 seconds' where session_id=${rsession.checkout_session_id}`
  await request('POST',refundPath+'/transaction-requests',refundToken,proofBody,202)
  const secondSession=await request('POST','/v1/refunds/'+refund.refund_id+'/checkout-sessions',apiKey,{},201)
  const secondPath='/v1/refund-checkout-sessions/'+secondSession.checkout_session_id
  const secondToken=new URL(secondSession.checkout_url).hash.slice(1)
  const secondModel=await request('GET',secondPath,secondToken)
  const secondProof=await recipient.signMessage({message:secondModel.wallet_challenge})
  await request('POST',secondPath+'/transaction-requests',secondToken,{wallet:recipient.address,wallet_proof:secondProof},202)
  await worker.tick()
  const concurrentDelivery=await Promise.all([[refundPath,refundToken,walletProof],[secondPath,secondToken,secondProof]].map(
    ([path,token,proof])=>app.inject({
      method:'POST',url:path+'/transaction-requests',headers:{authorization:'Bearer '+token},
      payload:{wallet:recipient.address,wallet_proof:proof},
    }),
  ))
  assert.deepEqual(concurrentDelivery.map(result=>result.statusCode).sort(),[200,409])
  assert.equal(concurrentDelivery.find(result=>result.statusCode===409).json().code,'refund_delivery_exists')
  const preparedRefund=concurrentDelivery.find(result=>result.statusCode===200).json()
  const refundRecovery=await request('GET','/v1/refunds/'+refund.refund_id,apiKey)
  assert.equal(BigInt(refundRecovery.recovery.reserved_nonce),BigInt(preparedRefund.transaction.nonce))
  assert.ok(BigInt(refundRecovery.recovery.preparation_block)>0n)
  await request('GET','/v1/refunds/'+refund.refund_id,outsider,undefined,404)
  await request('POST','/v1/refunds/'+refund.refund_id+'/cancellations',apiKey,{},409)
  await sql`update refunds set prepared_at=now()-interval '21 minutes' where id=${refund.refund_id}`
  await worker.tick()
  assert.equal((await request('GET',refundPath,refundToken)).status,'awaiting_signature')
  await sql`update refunds set first_delivered_at=now()-interval '6 minutes' where id=${refund.refund_id}`
  await worker.tick()
  assert.equal((await request('GET',refundPath,refundToken)).status,'recovery_required')
  const competingRefund=await request('POST',paymentPath+'/refunds',apiKey,{amount:'1000',reason:'sibling refund'},201)
  const competingSession=await request('POST','/v1/refunds/'+competingRefund.refund_id+'/checkout-sessions',apiKey,{},201)
  const competingToken=new URL(competingSession.checkout_url).hash.slice(1)
  const competingPath='/v1/refund-checkout-sessions/'+competingSession.checkout_session_id
  const competingModel=await request('GET',competingPath,competingToken)
  const competingProof=await recipient.signMessage({message:competingModel.wallet_challenge})
  const competingBody={wallet:recipient.address,wallet_proof:competingProof}
  await request('POST',competingPath+'/transaction-requests',competingToken,competingBody,202)
  await worker.tick()
  const conflict=await request('POST',competingPath+'/transaction-requests',competingToken,competingBody,409)
  assert.equal(conflict.code,'refund_nonce_unavailable')
  await request('POST','/v1/refunds/'+competingRefund.refund_id+'/cancellations',apiKey,{})
  const duplicateDelivery=await request('POST',refundPath+'/transaction-requests',refundToken,
    {wallet:recipient.address,wallet_proof:walletProof},409)
  assert.equal(duplicateDelivery.code,'refund_delivery_exists')
  const retiredHash='0x'+'cd'.repeat(32)
  const associate=(model,txHash)=>recipient.signMessage({
    message:model.wallet_association_challenge+'\nTransaction hash: '+txHash,
  })
  const retiredPayload={tx_hash:retiredHash,wallet_proof:await associate(refundModel,retiredHash)}
  await request('POST',refundPath+'/transaction-candidates',refundToken,{tx_hash:retiredHash,wallet_proof:walletProof},422)
  await request('POST',refundPath+'/transaction-candidates',refundToken,retiredPayload,201,retiredHash)
  await sql`update refund_transaction_submissions
    set submitted_at=date_trunc('second',now())-interval '31 minutes'+interval '123456 microseconds'
    where refund_id=${refund.refund_id} and tx_hash=${retiredHash}`
  await worker.tick()
  const [retired]=await sql`select rejected_at from refund_transaction_submissions where refund_id=${refund.refund_id} and tx_hash=${retiredHash}`
  assert.ok(retired.rejected_at)
  await request('POST',refundPath+'/transaction-candidates',refundToken,retiredPayload,200,retiredHash)
  const otherHash='0x'+'ce'.repeat(32)
  const conflictKey=await request('POST',refundPath+'/transaction-candidates',refundToken,{
    tx_hash:otherHash,wallet_proof:await associate(refundModel,otherHash),
  },409,retiredHash)
  assert.equal(conflictKey.code,'idempotency_conflict')

  const [replayed]=await sql`select rejected_at from refund_transaction_submissions where refund_id=${refund.refund_id} and tx_hash=${retiredHash}`
  assert.ok(replayed.rejected_at)
  await request('POST',refundPath+'/transaction-candidates',refundToken,retiredPayload,201,'register-again')
  const [reopened]=await sql`select rejected_at from refund_transaction_submissions where refund_id=${refund.refund_id} and tx_hash=${retiredHash}`
  assert.equal(reopened.rejected_at,null)
  const refundHash=await wallet(recipient).sendTransaction({to:preparedRefund.transaction.to,data:preparedRefund.transaction.data,
    nonce:Number(preparedRefund.transaction.nonce),value:0n})
  await rpc.request({method:'anvil_mine',params:['0x50']})
  await sql`update refunds set recovery_checked_at=null where id=${refund.refund_id}`
  const incompleteRefundReceipt=buildRelayer({sql:runtime,config,box},{getRpc:()=>({
    ...rpc,getTransactionReceipt:async options=>{
      const receipt=await rpc.getTransactionReceipt(options)
      return options.hash===refundHash?{...receipt,logs:[]}:receipt
    },
  })})
  await incompleteRefundReceipt.processRefundQueue()
  assert.equal((await sql`select 1 from settlement_receipt_observations where tx_hash=${refundHash}`).length,0)
  assert.equal((await sql`select 1 from settlement_unconfirmed_payouts where tx_hash=${refundHash}`).length,1)
  const disputedBalance=await request('GET',paymentPath,apiKey)
  assert.equal(disputedBalance.refundable_amount,'0')
  const blockedRefund=await request('POST',paymentPath+'/refunds',apiKey,{amount:'1',reason:'unconfirmed payout'},409)
  assert.equal(blockedRefund.code,'refund_reconciliation_required')
  await sql`update refund_transaction_submissions set checked_at=null where tx_hash=${refundHash}`
  await worker.tick()
  const discovered=await request('GET',refundPath,refundToken)
  assert.equal(discovered.recovered_tx_hash,refundHash)
  assert.equal(discovered.status,'recovery_required')
  const refundReceipt=await rpc.getTransactionReceipt({hash:refundHash})
  const [recordedBlock]=await sql`select observed_transfer_block_hash from refunds where id=${refund.refund_id}`
  assert.equal(recordedBlock.observed_transfer_block_hash,refundReceipt.blockHash)
  await sql`update refunds set observed_transfer_block_hash=${'0x'+'ac'.repeat(32)},observed_transfer_log_index=7
    where id=${refund.refund_id}`
  const [{other_candidates}]=await sql`select count(*) other_candidates from refund_transaction_submissions
    where refund_id=${refund.refund_id} and tx_hash<>${refundHash} and rejected_at is null`
  const extraCandidates=Array.from({length:8-Number(other_candidates)},(_,index)=>'0x'+(150+index).toString(16).repeat(32))
  for(const extra of extraCandidates)await sql`insert into refund_transaction_submissions
    (chain_id,tx_hash,refund_id,wallet_associated) values(31337,${extra},${refund.refund_id},false)`
  await request('POST',refundPath+'/transaction-candidates',refundToken,{tx_hash:refundHash,wallet_proof:await associate(refundModel,refundHash)},201)
  await sql`update refund_transaction_submissions set rejected_at=now()
    where refund_id=${refund.refund_id} and tx_hash in ${sql(extraCandidates)}`
  const oldPaymentHash=(await request('GET',paymentPath,apiKey)).receipt.tx_hash
  await request('POST',refundPath+'/transaction-candidates',refundToken,{
    tx_hash:oldPaymentHash,wallet_proof:await associate(refundModel,oldPaymentHash),
  },201)
  const missingOlderPayment=buildRelayer({sql:runtime,config,box},{getRpc:()=>({
    ...rpc,getTransactionReceipt:async options=>{
      if(options.hash===oldPaymentHash)throw Object.assign(Error('Receipt pruned'),{name:'TransactionReceiptNotFoundError'})
      return rpc.getTransactionReceipt(options)
    },
  })})
  await missingOlderPayment.tick()
  const [oldPaymentCandidate]=await sql`select rejected_at from refund_transaction_submissions
    where refund_id=${refund.refund_id} and tx_hash=${oldPaymentHash}`
  assert.ok(oldPaymentCandidate.rejected_at)
  const unrelatedOrder=await request('POST','/v1/payments',apiKey,{
    ...newPayment,order_id:'unrelated-settled-transfer',amount:'1',recipient_address:relayer.address,
  },201)
  await assert.rejects(sql`insert into checkout_sessions(id,payment_id,refund_id,token_hash,expires_at)
    values(${randomUUID()},${unrelatedOrder.payment_id},${refund.refund_id},${randomUUID()},now()+interval '1 minute')`,
    {code:'23503',constraint_name:'checkout_refund_payment_identity'})
  const unrelatedHash=await wallet(payer).writeContract({address:wbnb,abi:tokenAbi,functionName:'transfer',args:[relayer.address,1n]})
  const unrelatedReceipt=await rpc.waitForTransactionReceipt({hash:unrelatedHash})
  await rpc.request({method:'anvil_mine',params:['0x50']})
  const unrelatedSession=await request('POST','/v1/payments/'+unrelatedOrder.payment_id+'/checkout-sessions',apiKey,{},201)
  const unrelatedPermitId=randomUUID(), unrelatedAttemptId=randomUUID()
  await sql`insert into permit_requests(id,session_id,payment_id,chain_id,permit2_address,payer,spender,nonce,deadline)
    values(${unrelatedPermitId},${unrelatedSession.checkout_session_id},${unrelatedOrder.payment_id},31337,
      ${permit2},${payer.address.toLowerCase()},${relayer.address.toLowerCase()},${String(2n**200n)},1)`
  await sql`insert into payment_attempts(id,payment_id,chain_id,permit_request_id,relayer_address,status)
    values(${unrelatedAttemptId},${unrelatedOrder.payment_id},31337,${unrelatedPermitId},${relayer.address.toLowerCase()},'confirmed')`
  await sql`insert into transaction_candidates(chain_id,tx_hash,payment_attempt_id,route)
    values(31337,${unrelatedHash},${unrelatedAttemptId},'direct')`
  await sql`insert into transfer_evidence(chain_id,tx_hash,log_index,payment_id,block_hash,block_number)
    values(31337,${unrelatedHash},${unrelatedReceipt.logs[0].logIndex},${unrelatedOrder.payment_id},
      ${unrelatedReceipt.blockHash},${String(unrelatedReceipt.blockNumber)})`
  await sql`insert into settlement_receipt_observations(chain_id,tx_hash,block_number,block_hash,receipt_digest)
    values(31337,${unrelatedHash},${String(unrelatedReceipt.blockNumber)},${unrelatedReceipt.blockHash},'assigned payment fixture')`
  await sql`update payments set status='confirmed',payer=${payer.address.toLowerCase()},confirmed_at=now()
    where id=${unrelatedOrder.payment_id}`
  const unrelatedKey=JSON.stringify([wbnb,payer.address.toLowerCase(),relayer.address.toLowerCase(),
    unrelatedReceipt.logs[0].logIndex,'1'])
  const mismatchedKey=JSON.stringify([wbnb,payer.address.toLowerCase(),relayer.address.toLowerCase(),
    unrelatedReceipt.logs[0].logIndex,'2'])
  await sql`insert into settlement_unconfirmed_payouts(chain_id,tx_hash,block_hash,block_number,transfer_keys)
    values(31337,${unrelatedHash},${unrelatedReceipt.blockHash},${String(unrelatedReceipt.blockNumber)},
      ${[unrelatedKey,mismatchedKey]}::text[])`
  await request('POST',refundPath+'/transaction-candidates',refundToken,{
    tx_hash:unrelatedHash,wallet_proof:await associate(refundModel,unrelatedHash),
  },201)
  await worker.tick()
  const [ambiguousCandidate]=await sql`select rejected_at from refund_transaction_submissions
    where refund_id=${refund.refund_id} and tx_hash=${unrelatedHash}`
  assert.equal(ambiguousCandidate.rejected_at,null)
  await sql`update settlement_unconfirmed_payouts set transfer_keys=${[unrelatedKey]}::text[] where tx_hash=${unrelatedHash}`
  await sql`update refund_transaction_submissions set checked_at=null where refund_id=${refund.refund_id} and tx_hash=${unrelatedHash}`
  await worker.tick()
  const [unrelatedCandidate]=await sql`select rejected_at from refund_transaction_submissions
    where refund_id=${refund.refund_id} and tx_hash=${unrelatedHash}`
  assert.ok(unrelatedCandidate.rejected_at)
  assert.equal((await request('GET',refundPath,refundToken)).status,'recovery_required')
  const revertedUnrelatedHash=await wallet(payer).sendTransaction({to:wbnb,gas:23_000n,
    data:encodeFunctionData({abi:tokenAbi,functionName:'transfer',args:[relayer.address,2n**200n]})})
  const revertedUnrelatedReceipt=await rpc.waitForTransactionReceipt({hash:revertedUnrelatedHash})
  assert.equal(revertedUnrelatedReceipt.status,'reverted')
  await rpc.request({method:'anvil_mine',params:['0x50']})
  const revertedFingerprint=digest(JSON.stringify([revertedUnrelatedReceipt.blockHash,'reverted',[]]))
  await sql`insert into settlement_receipt_observations(chain_id,tx_hash,block_number,block_hash,receipt_digest)
    values(31337,${revertedUnrelatedHash},${String(revertedUnrelatedReceipt.blockNumber)},${revertedUnrelatedReceipt.blockHash},
      ${revertedFingerprint})`
  await request('POST',refundPath+'/transaction-candidates',refundToken,{
    tx_hash:revertedUnrelatedHash,wallet_proof:await associate(refundModel,revertedUnrelatedHash),
  },201)
  await worker.tick()
  const [revertedUnrelatedCandidate]=await sql`select rejected_at from refund_transaction_submissions
    where refund_id=${refund.refund_id} and tx_hash=${revertedUnrelatedHash}`
  assert.ok(revertedUnrelatedCandidate.rejected_at)
  const otherCancellationHash=await wallet(relayer).writeContract({address:wbnb,abi:tokenAbi,
    functionName:'transfer',args:[payer.address,0n]})
  const otherCancellationReceipt=await rpc.waitForTransactionReceipt({hash:otherCancellationHash})
  const otherCancellationTx=await rpc.getTransaction({hash:otherCancellationHash})
  assert.equal(otherCancellationReceipt.status,'success')
  await rpc.request({method:'anvil_mine',params:['0x50']})
  const canceledOtherRefundId=randomUUID()
  await sql`insert into refunds(id,payment_id,chain_id,amount,reason,source_address,status,expected_nonce,nonce_consumed_at)
    values(${canceledOtherRefundId},${unrelatedOrder.payment_id},31337,1,'other refund fixture',${relayer.address.toLowerCase()},
      'failed',${otherCancellationTx.nonce},now())`
  await sql`insert into refund_transaction_submissions(refund_id,chain_id,tx_hash,wallet_associated,finalized_revert_at,
      rejected_at,scanned_through_block,scanned_through_hash)
    values(${canceledOtherRefundId},31337,${otherCancellationHash},true,now(),now(),
      ${String(otherCancellationReceipt.blockNumber)},${otherCancellationReceipt.blockHash})`
  assert.ok(otherCancellationReceipt.logs.length>0)
  const cancellationFingerprint=digest(JSON.stringify([otherCancellationReceipt.blockHash,'success',otherCancellationReceipt.logs.map(log=>
    [log.address.toLowerCase(),log.topics.map(topic=>topic.toLowerCase()),log.data.toLowerCase(),log.logIndex])]))
  await sql`insert into settlement_receipt_observations(chain_id,tx_hash,block_number,block_hash,receipt_digest)
    values(31337,${otherCancellationHash},${String(otherCancellationReceipt.blockNumber)},${otherCancellationReceipt.blockHash},
      ${cancellationFingerprint})`
  await request('POST',refundPath+'/transaction-candidates',refundToken,{
    tx_hash:otherCancellationHash,wallet_proof:await associate(refundModel,otherCancellationHash),
  },201)
  await worker.tick()
  const [otherCancellationCandidate]=await sql`select rejected_at from refund_transaction_submissions
    where refund_id=${refund.refund_id} and tx_hash=${otherCancellationHash}`
  assert.ok(otherCancellationCandidate.rejected_at)
  const [canonicalObservation]=await sql`select observed_transfer_block_hash,observed_transfer_log_index
    from refunds where id=${refund.refund_id}`
  assert.equal(canonicalObservation.observed_transfer_block_hash,refundReceipt.blockHash)
  assert.equal(canonicalObservation.observed_transfer_log_index,refundReceipt.logs[0].logIndex)
  await sql`update refund_transaction_submissions set checked_at=null where tx_hash=${refundHash}`
  const inconsistentRefundNonce=buildRelayer({sql:runtime,config,box},{getRpc:()=>({
    ...rpc,getTransaction:async options=>{
      const transaction=await rpc.getTransaction(options)
      return options.hash===refundHash?{...transaction,nonce:transaction.nonce+1}:transaction
    },
  })})
  await inconsistentRefundNonce.processRefundQueue()
  const [preservedPayout]=await sql`select rejected_at from refund_transaction_submissions where tx_hash=${refundHash}`
  assert.equal(preservedPayout.rejected_at,null)
  const [preservedPositiveEvidence]=await sql`select transfer_keys from settlement_unconfirmed_payouts
    where tx_hash=${refundHash} and block_hash=${refundReceipt.blockHash}`
  assert.ok(preservedPositiveEvidence.transfer_keys.some(key=>JSON.parse(key).at(-1)===refund.amount))
  assert.ok(!(await request('GET',refundPath,refundToken)).operator_reconciliation_required)
  await sql`update refund_transaction_submissions set submitted_at=now()-interval '31 minutes'
    where refund_id=${refund.refund_id} and tx_hash=${retiredHash}`
  await sql`update refund_transaction_submissions set rejected_at=now()
    where refund_id=${refund.refund_id} and tx_hash=${retiredHash}`
  const differentCanonicalBlock=await rpc.getBlock({blockNumber:refundReceipt.blockNumber+1n})
  await sql`insert into settlement_unconfirmed_payouts (chain_id,tx_hash,block_hash,block_number)
    values(31337,${refundHash},${differentCanonicalBlock.hash},${String(differentCanonicalBlock.number)})`
  await sql`update refund_transaction_submissions set checked_at=null where tx_hash=${refundHash}`
  await worker.processRefundQueue()
  assert.equal((await request('GET',refundPath,refundToken)).status,'recovery_required')
  await sql`delete from settlement_unconfirmed_payouts where tx_hash=${refundHash}
    and block_hash=${differentCanonicalBlock.hash}`
  for(const contradiction of ['amount','nonce','payout_block']) {
    await sql`update refund_transaction_submissions set checked_at=null,replacement_scan_block=null
      where refund_id=${refund.refund_id} and completed_at is null`
    let payoutLogRead=false
    const inconsistentRefund=buildRelayer({sql:runtime,config,box},{getRpc:()=>({
      ...rpc,
      getBlock:async options=>{
        const block=await rpc.getBlock(options)
        return contradiction==='payout_block'&&payoutLogRead&&options.blockNumber===refundReceipt.blockNumber
          ?{...block,hash:'0x'+'e5'.repeat(32),transactions:[]}:block
      },
      getLogs:async options=>{
        const logs=await rpc.getLogs(options)
        payoutLogRead||=logs.some(log=>log.transactionHash===refundHash)
        return contradiction==='amount'?logs.map(log=>log.transactionHash===refundHash
          ?{...log,args:{...log.args,value:log.args.value-1n}}:log):logs
      },
      getTransactionCount:async options=>contradiction==='nonce'&&options.address.toLowerCase()===recipient.address.toLowerCase()
        ?Number(preparedRefund.transaction.nonce):rpc.getTransactionCount(options),
    })})
    await inconsistentRefund.processRefundQueue()
    assert.equal((await request('GET',refundPath,refundToken)).status,'recovery_required')
    const [confirmedEvent]=await sql`select 1 from outbox_events where entity_id=${refund.refund_id}`
    assert.equal(confirmedEvent,undefined)
  }
  const [provisionalAmounts]=await sql`select transfer_keys from settlement_unconfirmed_payouts where tx_hash=${refundHash}
    and block_hash=${refundReceipt.blockHash}`
  assert.deepEqual(new Set(provisionalAmounts.transfer_keys.map(key=>JSON.parse(key).at(-1))),
    new Set([refund.amount,(BigInt(refund.amount)-1n).toString()]))
  // Isolate the independently detected duplicate-payout scenario below.
  await sql`delete from settlement_unconfirmed_payouts where tx_hash=${refundHash}`
  await sql`update refund_transaction_submissions set rejected_at=null,checked_at=null
    where refund_id=${refund.refund_id} and tx_hash=${retiredHash}`
  const duplicateRefundHash='0x'+'14'.repeat(32)
  const duplicateRefundWorker=buildRelayer({sql:runtime,config,box},{getRpc:()=>({
    ...rpc,getBlock:async options=>{
      const block=await rpc.getBlock(options)
      return block.number===refundReceipt.blockNumber?{...block,transactions:[...block.transactions,duplicateRefundHash]}:block
    },
    getLogs:async options=>{
      const logs=await rpc.getLogs(options)
      const exact=logs.find(log=>log.transactionHash===refundHash)
      return exact?[...logs,{...exact,transactionHash:duplicateRefundHash,logIndex:99}]:logs
    },
  })})
  await sql`update refund_transaction_submissions set checked_at=null,replacement_scan_block=null
    where refund_id=${refund.refund_id} and completed_at is null`
  await duplicateRefundWorker.processRefundQueue()
  assert.equal((await request('GET',paymentPath,apiKey)).refundable_amount,'0')
  assert.equal((await request('GET',refundPath,refundToken)).operator_reconciliation_required,true)
  await sql`update refund_transfer_conflicts set resolved_at=now() where refund_id=${refund.refund_id}
    and tx_hash=${duplicateRefundHash}`
  await sql`update refunds set observed_transfer_conflict=false,observed_transfer_conflict_hash=null,
    observed_transfer_conflict_log_index=null where id=${refund.refund_id}`
  const limitedLogWorker=(limit,onLimit,keepPending=false)=>buildRelayer({sql:runtime,config,box},{getRpc:()=>({
    ...rpc,getTransactionCount:async options=>{
      const nonce=await rpc.getTransactionCount(options)
      return keepPending&&options.address.toLowerCase()===recipient.address.toLowerCase()&&['pending','latest'].includes(options.blockTag)
        ?nonce+1:nonce
    },
    getLogs:async options=>{
      if(options.toBlock-options.fromBlock+1n>limit) {
        onLimit()
        throw Error('block range exceeds provider limit')
      }
      const upperHex=value=>'0x'+value.slice(2).toUpperCase()
      const logs=await rpc.getLogs(options)
      return logs.map(log=>({...log,
        transactionHash:upperHex(log.transactionHash),blockHash:upperHex(log.blockHash)}))
    },
  })})
  let payoutRangeLimits=0
  const limitedPayout=limitedLogWorker(1n,()=>payoutRangeLimits++,true)
  for(let iteration=0;iteration<36;iteration++) {
    await rpc.request({method:'anvil_mine',params:['0x28']})
    await sql`update refund_transaction_submissions set checked_at=null where refund_id=${refund.refund_id} and completed_at is null`
    await limitedPayout.processRefundQueue()
    if((await request('GET',refundPath,refundToken)).status==='confirmed')break
  }
  assert.ok(payoutRangeLimits>0)
  const refunded=await request('GET','/v1/refunds/'+refund.refund_id,apiKey)
  assert.equal(refunded.status,'confirmed')
  assert.equal(refunded.receipt.tx_hash,refundHash)
  const [unfinished]=await sql`select count(*) as total from refund_transaction_submissions
    where refund_id=${refund.refund_id} and completed_at is null`
  assert.equal(Number(unfinished.total),0)
  const paymentWithRefund=await request('GET',paymentPath,apiKey)
  assert.equal(paymentWithRefund.refund_status,'partial')
  assert.ok(paymentWithRefund.receipt.tx_hash)
  const [refundEvents]=await sql`select count(*) count from outbox_events where event_type='refund.confirmed'`
  assert.equal(Number(refundEvents.count),1)
  const [refundEvent]=await sql`select body from outbox_events where entity_id=${refund.refund_id}`
  assert.equal(refundEvent.body.confirmed_refund_amount,refund.amount)

  const failedRefund=await request('POST',paymentPath+'/refunds',apiKey,{amount:'3999999999999999',reason:'requested'},201)
  const failedSession=await request('POST','/v1/refunds/'+failedRefund.refund_id+'/checkout-sessions',apiKey,{},201)
  const failedToken=new URL(failedSession.checkout_url).hash.slice(1)
  const failedPath='/v1/refund-checkout-sessions/'+failedSession.checkout_session_id
  const failedModel=await request('GET',failedPath,failedToken)
  const failedProof=await recipient.signMessage({message:failedModel.wallet_challenge})
  await request('POST',failedPath+'/transaction-requests',failedToken,{wallet:recipient.address,wallet_proof:failedProof},202)
  await worker.tick()
  const failedRequest=await request('POST',failedPath+'/transaction-requests',failedToken,{wallet:recipient.address,wallet_proof:failedProof})
  const failedHash=await wallet(recipient).sendTransaction({to:failedRequest.transaction.to,data:failedRequest.transaction.data,
    nonce:Number(failedRequest.transaction.nonce),value:0n,gas:23000n})
  const failedReceipt=await rpc.waitForTransactionReceipt({hash:failedHash})
  assert.equal(failedReceipt.status,'reverted')
  await sql`update refunds set observed_transfer_hash=${failedHash},observed_transfer_log_index=7,
    observed_transfer_block_hash=${'0x'+'ca'.repeat(32)},observed_transfer_block_number=${String(failedReceipt.blockNumber)}
    where id=${failedRefund.refund_id}`
  const failedCandidate={tx_hash:failedHash,wallet_proof:await associate(failedModel,failedHash)}
  await request('POST',failedPath+'/transaction-candidates',failedToken,failedCandidate,201,failedHash)
  await rpc.request({method:'anvil_mine',params:['0xa50']})
  const resumeScan=async(runner=worker,requeue=true)=>{
    if(requeue)await sql`update refund_transaction_submissions set checked_at=null where refund_id=${failedRefund.refund_id}`
    await runner.tick()
    const [saved]=await sql`select scanned_through_block,scanned_through_hash from refund_transaction_submissions
      where refund_id=${failedRefund.refund_id} and tx_hash=${failedHash}`
    return saved
  }
  const [{prepared_block:failedCheckpoint}]=await sql`select prepared_block from refunds where id=${failedRefund.refund_id}`
  const intermediateEnd=BigInt(failedCheckpoint)+2500n
  for(const removed of [true,false]) {
    const inconsistentLogWorker=buildRelayer({sql:runtime,config,box},{getRpc:()=>({
      ...rpc,getLogs:async options=>[{
        removed,blockNumber:options.fromBlock,blockHash:failedReceipt.blockHash,address:wbnb,transactionHash:failedHash,logIndex:0,
        args:{from:recipient.address,to:payer.address,value:removed?1n:undefined},
      }],
    })})
    assert.deepEqual({...await resumeScan(inconsistentLogWorker)},{scanned_through_block:null,scanned_through_hash:null})
  }
  assert.ok(!(await request('GET',failedPath,failedToken)).operator_reconciliation_required)
  assert.ok(BigInt((await request('GET',paymentPath,apiKey)).refundable_amount)>0n)
  const failedFingerprint=digest(JSON.stringify([failedReceipt.blockHash,'reverted',[]]))
  await sql`insert into settlement_receipt_observations(chain_id,tx_hash,block_number,block_hash,receipt_digest,disputed_at)
    values(31337,${failedHash},${String(failedReceipt.blockNumber)},${failedReceipt.blockHash},${failedFingerprint},now())
    on conflict (chain_id,tx_hash,block_hash) do update set disputed_at=excluded.disputed_at`
  const [unconfirmedFailedPayout]=await sql`select 1 from settlement_unconfirmed_payouts where tx_hash=${failedHash}`
  assert.equal(unconfirmedFailedPayout,undefined)
  assert.equal((await request('GET',paymentPath,apiKey)).refundable_amount,'0')
  assert.equal((await request('POST',paymentPath+'/refunds',apiKey,{amount:'1',reason:'disputed receipt'},409)).code,'refund_reconciliation_required')
  await sql`delete from settlement_receipt_observations where tx_hash=${failedHash} and block_hash=${failedReceipt.blockHash}`
  assert.ok(BigInt((await request('GET',paymentPath,apiKey)).refundable_amount)>0n)
  let scannedIntermediatePage=false
  const changingPageWorker=buildRelayer({sql:runtime,config,box},{getRpc:()=>({
    ...rpc,
    getLogs:async options=>{
      const logs=await rpc.getLogs(options)
      if(options.toBlock===intermediateEnd)scannedIntermediatePage=true
      return logs
    },
    getBlock:async options=>{
      const block=await rpc.getBlock(options)
      if(options.blockNumber===intermediateEnd&&scannedIntermediatePage)return {...block,hash:'0x'+'11'.repeat(32)}
      return block
    },
  })})
  assert.deepEqual({...await resumeScan(changingPageWorker)},{scanned_through_block:null,scanned_through_hash:null})
  assert.equal(scannedIntermediatePage,true)
  let scannedCancellation=false
  const changedCancellationWorker=buildRelayer({sql:runtime,config,box},{getRpc:()=>({
    ...rpc,
    getLogs:async options=>{
      const logs=await rpc.getLogs(options)
      if(options.toBlock===intermediateEnd)scannedCancellation=true
      return logs
    },
    getBlock:async options=>{
      const block=await rpc.getBlock(options)
      if(options.blockNumber===failedReceipt.blockNumber&&scannedCancellation) {
        return {...block,hash:'0x'+'74'.repeat(32),transactions:[]}
      }
      return block
    },
  })})
  assert.deepEqual({...await resumeScan(changedCancellationWorker)},{scanned_through_block:null,scanned_through_hash:null})
  assert.equal(scannedCancellation,true)
  const firstPage=await resumeScan()
  assert.ok(firstPage.scanned_through_hash)
  const savedBlock=BigInt(firstPage.scanned_through_block)
  const previousTarget=await rpc.getBlock({blockTag:'finalized'})
  const laggingHead=await rpc.getBlock({blockNumber:savedBlock+1n})
  assert.ok(laggingHead.number<previousTarget.number)
  const laggingWorker=buildRelayer({sql:runtime,config,box},{getRpc:()=>({
    ...rpc,getBlock:options=>options.blockTag==='finalized'?laggingHead:rpc.getBlock(options),
  })})
  assert.deepEqual({...await resumeScan(laggingWorker)},{...firstPage})
  assert.equal((await request('GET','/v1/refunds/'+failedRefund.refund_id,apiKey)).status,'recovery_required')
  await sql`update refund_transaction_submissions set scan_target_hash=${'0x'+'97'.repeat(32)}
    where refund_id=${failedRefund.refund_id} and tx_hash=${failedHash}`
  assert.deepEqual({...await resumeScan()},{scanned_through_block:null,scanned_through_hash:null})
  assert.deepEqual({...await resumeScan()},{...firstPage})
  let movedClaim=false
  const staleRefundWorker=buildRelayer({sql:runtime,config,box},{getRpc:()=>({
    ...rpc,
    getLogs:async options=>{
      if(!movedClaim&&options.fromBlock===savedBlock+1n) {
        movedClaim=true
        await sql`update refund_transaction_submissions set claim_generation=claim_generation+1
          where refund_id=${failedRefund.refund_id} and tx_hash=${failedHash}`
      }
      return rpc.getLogs(options)
    },
  })})
  assert.deepEqual({...await resumeScan(staleRefundWorker)},{...firstPage})
  assert.equal(movedClaim,true)
  assert.equal((await request('GET','/v1/refunds/'+failedRefund.refund_id,apiKey)).status,'recovery_required')
  let resumedScan=false
  const changedSavedPage=buildRelayer({sql:runtime,config,box},{getRpc:()=>({
    ...rpc,
    getLogs:async options=>{
      const logs=await rpc.getLogs(options)
      if(options.fromBlock===savedBlock+1n)resumedScan=true
      return logs
    },
    getBlock:async options=>{
      const block=await rpc.getBlock(options)
      return options.blockNumber===savedBlock&&resumedScan?{...block,hash:'0x'+'24'.repeat(32)}:block
    },
  })})
  assert.deepEqual({...await resumeScan(changedSavedPage)},{...firstPage})
  assert.equal(resumedScan,true)
  await sql`update refund_transaction_submissions set scanned_through_hash=${'0x'+'99'.repeat(32)}
    where refund_id=${failedRefund.refund_id} and tx_hash=${failedHash}`
  assert.deepEqual({...await resumeScan()},{scanned_through_block:null,scanned_through_hash:null})
  assert.deepEqual({...await resumeScan()},{...firstPage})
  let cancellationRangeLimits=0
  const limitedCancellation=limitedLogWorker(1n,()=>cancellationRangeLimits++)
  let lastPage
  for(let iteration=0;iteration<16;iteration++) {
    await rpc.request({method:'anvil_mine',params:['0x28']})
    lastPage=await resumeScan(limitedCancellation,false)
    if((await request('GET','/v1/refunds/'+failedRefund.refund_id,apiKey)).status==='failed')break
  }
  assert.ok(cancellationRangeLimits>0)
  assert.ok(BigInt(lastPage.scanned_through_block)>BigInt(firstPage.scanned_through_block))
  assert.equal((await request('GET','/v1/refunds/'+failedRefund.refund_id,apiKey)).status,'failed')
  await request('POST',failedPath+'/transaction-candidates',failedToken,failedCandidate,200,failedHash)

  for(const reverted of [false,true]) {
    const canceledRefund=await request('POST',paymentPath+'/refunds',apiKey,{amount:'1000',reason:reverted?'orphan with reverted replacement':'orphan cancellation'},201)
    const canceledSession=await request('POST','/v1/refunds/'+canceledRefund.refund_id+'/checkout-sessions',apiKey,{},201)
    const canceledToken=new URL(canceledSession.checkout_url).hash.slice(1)
    const canceledPath='/v1/refund-checkout-sessions/'+canceledSession.checkout_session_id
    const canceledModel=await request('GET',canceledPath,canceledToken)
    const canceledProof=await recipient.signMessage({message:canceledModel.wallet_challenge})
    const canceledBody={wallet:recipient.address,wallet_proof:canceledProof}
    await request('POST',canceledPath+'/transaction-requests',canceledToken,canceledBody,202)
    await worker.tick()
    const canceledRequest=await request('POST',canceledPath+'/transaction-requests',canceledToken,canceledBody)
    const refundCancellation=await wallet(recipient).sendTransaction({
      to:reverted?wbnb:payer.address,value:reverted?0n:1n,nonce:Number(canceledRequest.transaction.nonce),
      ...(reverted?{gas:23000n,data:canceledRequest.transaction.data}:{}),
    })
    const canonicalCancellation=await rpc.waitForTransactionReceipt({hash:refundCancellation})
    assert.equal(canonicalCancellation.status,reverted?'reverted':'success')
    const prunedOrphan='0x'+(reverted?'9c':'9a').repeat(32),prunedBlock='0x'+'a4'.repeat(32)
    for(const txHash of (reverted?[prunedOrphan,refundCancellation]:[prunedOrphan])){
      await request('POST',canceledPath+'/transaction-candidates',canceledToken,{
        tx_hash:txHash,wallet_proof:await associate(canceledModel,txHash),
      },201)
    }
    await rpc.request({method:'anvil_mine',params:['0x50']})
    const canonicalTx=await rpc.getTransaction({hash:refundCancellation})
    const cancellationWorker=buildRelayer({sql:runtime,config,box},{getRpc:()=>({
      ...rpc,
      getTransaction:async options=>reverted&&options.hash===prunedOrphan
        ?{...canonicalTx,hash:prunedOrphan,blockHash:prunedBlock,from:relayer.address,nonce:0}:rpc.getTransaction(options),
      getTransactionReceipt:async options=>options.hash===prunedOrphan
        ?{...canonicalCancellation,transactionHash:prunedOrphan,blockHash:prunedBlock,logs:[]}
        :rpc.getTransactionReceipt(options),
      getBlock:async options=>{
        if(options.blockHash===prunedBlock)throw Object.assign(Error('orphan block pruned'),{name:'BlockNotFoundError'})
        return rpc.getBlock(options)
      },
    })})
    if(!reverted) {
      await sql`update refunds set status='recovery_required',observed_transfer_hash=${prunedOrphan},
        observed_transfer_log_index=0,observed_transfer_block_hash=${prunedBlock},
        observed_transfer_block_number=${String(canonicalCancellation.blockNumber)} where id=${canceledRefund.refund_id}`
      await cancellationWorker.processRefundQueue()
      assert.equal((await request('GET',canceledPath,canceledToken)).recovered_tx_hash,refundCancellation)
      const extraHashes=Array.from({length:7},(_,index)=>'0x'+(0x10+index).toString(16).repeat(32))
      await sql`insert into refund_transaction_submissions(chain_id,refund_id,tx_hash)
        values ${sql(extraHashes.map(hash=>[31337,canceledRefund.refund_id,hash]))}`
      await request('POST',canceledPath+'/transaction-candidates',canceledToken,{
        tx_hash:refundCancellation,wallet_proof:await associate(canceledModel,refundCancellation),
      },201)
      await sql`update refund_transaction_submissions set rejected_at=now() where refund_id=${canceledRefund.refund_id}
        and tx_hash in ${sql(extraHashes)}`
      await sql`update refund_transaction_submissions set checked_at=null where refund_id=${canceledRefund.refund_id}`
    }
    await cancellationWorker.processRefundQueue()
    await cancellationWorker.processRefundQueue()
    assert.equal((await request('GET','/v1/refunds/'+canceledRefund.refund_id,apiKey)).status,'failed')
  }
  const drained=await wallet(recipient).writeContract({
    address:wbnb,abi:tokenAbi,functionName:'transfer',args:[relayer.address,4000000000000000n],
  })
  assert.equal((await rpc.waitForTransactionReceipt({hash:drained})).status,'success')
  await rpc.request({method:'anvil_mine',params:['0x50']})
  const replacementRefund=await request('POST',paymentPath+'/refunds',apiKey,{amount:'4000000000000000',reason:'new request'},201)
  // A transport timeout after offering a sponsored candidate should keep the
  // original attempt and nonce. The local node mines the paid replacement.
  async function authorizePayment(orderId) {
    const payment=await request('POST','/v1/payments',apiKey,{...newPayment,order_id:orderId},201)
    const paymentPath='/v1/payments/'+payment.payment_id
    const session=await request('POST',paymentPath+'/checkout-sessions',apiKey,{},201)
    const widget='/v1/checkout-sessions/'+session.checkout_session_id
    const token=new URL(session.checkout_url).hash.slice(1)
    const approval=await wallet(payer).writeContract({address:wbnb,abi:tokenAbi,functionName:'approve',args:[permit2,BigInt(payment.amount)]})
    assert.equal((await rpc.waitForTransactionReceipt({hash:approval})).status,'success')
    await rpc.request({method:'anvil_mine',params:['0x50']})
    await checkAllowance(widget,token)
    const prepared=await request('POST',widget+'/permit-requests',token,{payer_address:payer.address},201)
    const attempt=await request('POST',widget+'/payment-attempts',token,{
      permit_request_id:prepared.permit_request_id,signature:await payer.signTypedData(prepared.typed_data),
    },201)
    return {payment,paymentPath,attemptId:attempt.payment_attempt_id}
  }
  const {payment:fallback,paymentPath:fallbackPath}=await authorizePayment('fallback-order')
  profile.megaFuel='http://127.0.0.1:1'
  let startedBroadcast, acknowledgeBroadcast
  const offered=new Promise(resolve=>{startedBroadcast=resolve})
  const acknowledgement=new Promise(resolve=>{acknowledgeBroadcast=resolve})
  const fallbackWorker=buildRelayer({sql:runtime,config,box},{sign,provider:async(_url,method,params)=>{
    if(method==='pm_isSponsorable')return {sponsorable:true}
    startedBroadcast(keccak256(params[0]))
    return acknowledgement
  }})
  const staleWorker=fallbackWorker.processSettlement()
  const sponsoredHashBeforeTakeover=await offered
  const [unknown]=await sql`select * from payment_attempts where payment_id=${fallback.payment_id}`
  assert.equal(unknown.status,'signed')
  await sql`update payment_attempts set next_check=now(),lease_until=now()-interval '1 second',status='reconciling'
    where id=${unknown.id}`
  const orphanedSponsoredBlock=await rpc.getBlock({blockTag:'finalized'})
  await sql`insert into settlement_unconfirmed_payouts(chain_id,tx_hash,block_hash,block_number)
    values(31337,${sponsoredHashBeforeTakeover},${'0x'+'e7'.repeat(32)},${String(orphanedSponsoredBlock.number)})`
  const orphanedSponsoredWorker=buildRelayer({sql:runtime,config,box},{sign,getRpc:()=>({
    ...rpc,
    getTransactionReceipt:async options=>options.hash===sponsoredHashBeforeTakeover
      ?{transactionHash:sponsoredHashBeforeTakeover,blockHash:'0x'+'e7'.repeat(32),
        blockNumber:orphanedSponsoredBlock.number,status:'reverted',logs:[]}
      :rpc.getTransactionReceipt(options),
  })})
  await orphanedSponsoredWorker.processSettlement()
  acknowledgeBroadcast(sponsoredHashBeforeTakeover)
  await staleWorker
  const candidates=await sql`select * from transaction_candidates where payment_attempt_id=${unknown.id} order by route`
  assert.deepEqual(candidates.map(c=>c.route),['direct','sponsored'])
  assert.equal(candidates.find(candidate=>candidate.route==='sponsored').acknowledged_at,null)
  const {parseTransaction}=await import('viem')
  const txs=candidates.map(c=>parseTransaction(box.open(c.raw_box)))
  assert.equal(txs[0].nonce,txs[1].nonce)
  assert.equal(txs[0].data,txs[1].data)
  await rpc.request({method:'anvil_mine',params:['0x50']})
  const directHash=candidates.find(candidate=>candidate.route==='direct').tx_hash
  const sponsoredHashBeforeFinality=candidates.find(candidate=>candidate.route==='sponsored').tx_hash
  const directReceipt=await rpc.getTransactionReceipt({hash:directHash})
  const historicalSponsoredBlock='0x'+'bc'.repeat(32)
  const unavailableLogsRevert=buildRelayer({sql:runtime,config,box},{getRpc:()=>({
    ...rpc,
    getLogs:async()=>{throw Error('Log service unavailable')},
    getTransactionReceipt:async({hash})=>hash===directHash
      ?{...directReceipt,status:'reverted',logs:[]}:rpc.getTransactionReceipt({hash}),
  })})
  await sql`update payment_attempts set next_check=now() where id=${unknown.id}`
  await unavailableLogsRevert.processSettlement()
  const [inconclusiveRevert]=await sql`select receipt_digest,disputed_at from settlement_receipt_observations
    where tx_hash=${directHash} and block_hash=${directReceipt.blockHash}`
  assert.ok(inconclusiveRevert.receipt_digest)
  assert.equal(inconclusiveRevert.disputed_at,null)
  await sql`update payment_attempts set next_check=now() where id=${unknown.id}`
  await worker.processSettlement()
  const [contradictedRevert]=await sql`select disputed_at from settlement_receipt_observations
    where tx_hash=${directHash} and block_hash=${directReceipt.blockHash}`
  assert.ok(contradictedRevert.disputed_at)
  assert.equal((await request('GET',fallbackPath,apiKey)).status,'processing')
  await sql`delete from settlement_receipt_observations where tx_hash=${directHash}`
  await sql`update transaction_candidates set finalized_receipt_digest=null,finalized_receipt_block_number=null,
    finalized_receipt_block_hash=null where tx_hash=${directHash}`
  await sql`update payment_attempts set receipt_conflict_at=null where id=${unknown.id}`
  const incompleteWorker=buildRelayer({sql:runtime,config,box},{getRpc:()=>({
    ...rpc,
    getLogs:async options=>options.fromBlock===directReceipt.blockNumber&&options.toBlock===directReceipt.blockNumber
      ?[]:rpc.getLogs(options),
    getBlock:async options=>{
      const block=await rpc.getBlock(options)
      return !options.includeTransactions&&block.hash===directReceipt.blockHash
        ?{...block,hash:historicalSponsoredBlock,transactions:[sponsoredHashBeforeFinality]}:block
    },
    getTransactionReceipt:async({hash})=>{
      if(hash===sponsoredHashBeforeFinality)return {...directReceipt,transactionHash:hash,blockHash:historicalSponsoredBlock,status:'reverted',logs:[]}
      throw Error('failed to load the direct receipt')
    },
  })})
  await sql`update payment_attempts set next_check=now() where id=${unknown.id}`
  await incompleteWorker.processSettlement()
  assert.equal((await request('GET',fallbackPath,apiKey)).status,'processing')
  const [sponsoredObservation]=await sql`select finalized_receipt_digest from transaction_candidates
    where tx_hash=${sponsoredHashBeforeFinality}`
  assert.ok(sponsoredObservation.finalized_receipt_digest)
  const successfulWithMissing=buildRelayer({sql:runtime,config,box},{getRpc:()=>({
    ...rpc,getTransactionReceipt:async({hash})=>{
      if(hash===sponsoredHashBeforeFinality)throw Error('sponsored receipt endpoint is unavailable')
      return rpc.getTransactionReceipt({hash})
    },
  })})
  await sql`update payment_attempts set next_check=now() where id=${unknown.id}`
  await successfulWithMissing.processSettlement()
  assert.equal((await request('GET',fallbackPath,apiKey)).status,'processing')
  const [observed]=await sql`select finalized_receipt_digest from transaction_candidates where tx_hash=${directHash}`
  assert.ok(observed.finalized_receipt_digest)
  const unsupportedRevert=buildRelayer({sql:runtime,config,box},{getRpc:()=>({
    ...rpc,
    getBlock:async options=>{
      const block=await rpc.getBlock(options)
      return !options.includeTransactions&&block.hash===directReceipt.blockHash
        ?{...block,hash:historicalSponsoredBlock,transactions:[sponsoredHashBeforeFinality]}:block
    },
    getTransactionReceipt:async({hash})=>{
      if(hash===sponsoredHashBeforeFinality)return {...directReceipt,transactionHash:hash,blockHash:historicalSponsoredBlock,status:'reverted',logs:[]}
      throw Object.assign(Error('missing receipt'),{name:'TransactionReceiptNotFoundError'})
    },
  })})
  await sql`update payment_attempts set next_check=now() where id=${unknown.id}`
  await unsupportedRevert.processSettlement()
  assert.equal((await request('GET',fallbackPath,apiKey)).status,'processing')
  const [conflicting]=await sql`select receipt_conflict_at,status from payment_attempts where id=${unknown.id}`
  assert.equal(conflicting.status,'reconciling')
  assert.ok(conflicting.receipt_conflict_at)
  await sql`update permit_requests set deadline=1 where id=${unknown.permit_request_id}`
  await sql`update payment_attempts set next_check=now() where id=${unknown.id}`
  const unconsumedWorker=buildRelayer({sql:runtime,config,box},{getRpc:()=>({
    ...rpc,getTransactionReceipt:async()=>{throw Error('receipt_backend_unavailable')},
    getTransactionCount:async()=>Number(unknown.relayer_nonce),
  })})
  await unconsumedWorker.processSettlement()
  const [unconsumed]=await sql`select status,nonce_consumed_at from payment_attempts where id=${unknown.id}`
  assert.deepEqual({...unconsumed},{status:'reconciling',nonce_consumed_at:null})
  await sql`update payment_attempts set next_check=now() where id=${unknown.id}`
  const noArchiveWorker=buildRelayer({sql:runtime,config,box},{getRpc:()=>({
    ...rpc,
    getTransactionCount:options=>{
      if(options.blockNumber===BigInt(unknown.relayer_nonce_block))throw Error('historical_state_pruned')
      return rpc.getTransactionCount(options)
    },
  })})
  await noArchiveWorker.processSettlement()
  const [reconciling]=await sql`select status,relayer_nonce,nonce_consumed_at from payment_attempts where id=${unknown.id}`
  assert.equal(reconciling.status,'reconciling')
  assert.ok(reconciling.nonce_consumed_at)
  const [expiredPayload]=await sql`select a.signature_box, count(c.raw_box) as raw_boxes
    from payment_attempts a join transaction_candidates c on c.payment_attempt_id=a.id
    where a.id=${unknown.id} group by a.id`
  assert.equal(expiredPayload.signature_box,null)
  assert.equal(Number(expiredPayload.raw_boxes),0)
  assert.equal(reconciling.relayer_nonce,unknown.relayer_nonce)
  assert.equal((await request('GET',fallbackPath,apiKey)).status,'processing')
  await sql`update payment_attempts set next_check=now() where id=${unknown.id}`
  await fallbackWorker.tick()
  await fallbackWorker.tick()
  assert.equal((await request('GET',fallbackPath,apiKey)).status,'confirmed')
  const [confirmed]=await sql`select count(*) count from outbox_events where entity_id=${fallback.payment_id}`
  assert.equal(Number(confirmed.count),1)

  const late=await authorizePayment('late-sponsored-order')
  let sponsoredBytes,sponsoredHash,directAttempts=0
  const sponsoredSubmissions=[]
  const lateSponsorship=buildRelayer({sql:runtime,config,box},{
    sign:(context,profile,input)=>{
      if(input.mode==='direct'&&++directAttempts===1)throw Error('direct_gas_budget_exceeded')
      return sign(context,profile,input)
    },
    provider:async(_url,method,params)=>{
      if(method==='pm_isSponsorable')return {sponsorable:true}
      sponsoredSubmissions.push(params[0])
      sponsoredBytes=params[0]
      throw Error('simulated_ack_loss')
    },
    getRpc:()=>({...rpc,sendRawTransaction:async()=>{
      await rpc.request({method:'anvil_setNextBlockBaseFeePerGas',params:['0x0']})
      sponsoredHash=await rpc.sendRawTransaction({serializedTransaction:sponsoredBytes})
      throw Error('nonce consumed by the sponsored transaction')
    }}),
  })
  await lateSponsorship.processSettlement()
  await sql`update transaction_candidates set broadcast_attempted_at=now()-interval '31 seconds'
    where payment_attempt_id=${late.attemptId}`
  await sql`update payment_attempts set next_check=now() where id=${late.attemptId}`
  await lateSponsorship.processSettlement()
  assert.equal(sponsoredSubmissions.length,2)
  assert.equal(sponsoredSubmissions[0],sponsoredSubmissions[1])
  const originalSponsor=profile.megaFuel
  profile.megaFuel=undefined
  await sql`update transaction_candidates set broadcast_attempted_at=null where payment_attempt_id=${late.attemptId}`
  await sql`update payment_attempts set next_check=now(),status='signed' where id=${late.attemptId}`
  directAttempts=0
  await lateSponsorship.processSettlement()
  const [unsent]=await sql`select broadcast_attempted_at from transaction_candidates where payment_attempt_id=${late.attemptId}`
  assert.equal(unsent.broadcast_attempted_at,null)
  assert.equal(directAttempts,1)
  assert.equal(sponsoredSubmissions.length,2)
  await sql`update payment_attempts set next_check=now() where id=${late.attemptId}`
  await lateSponsorship.processSettlement()
  profile.megaFuel=originalSponsor
  assert.ok(sponsoredHash)
  assert.equal((await rpc.waitForTransactionReceipt({hash:sponsoredHash})).status,'success')
  await rpc.request({method:'anvil_mine',params:['0x50']})
  await sql`update payment_attempts set next_check=now() where id=${late.attemptId}`
  await sql`update permit_requests set deadline=1 where id=(select permit_request_id from payment_attempts where id=${late.attemptId})`
  const receiptOnlyWorker=buildRelayer({sql:runtime,config,box},{getRpc:()=>({
    ...rpc,getTransactionCount:async()=>{throw Error('nonce_rpc_unavailable')},
  })})
  await receiptOnlyWorker.processSettlement()
  const latePayment=await request('GET',late.paymentPath,apiKey)
  assert.equal(latePayment.status,'confirmed')
  assert.equal(latePayment.receipt.tx_hash,sponsoredHash)
  const [lateEvents]=await sql`select count(*) count from outbox_events where entity_id=${late.payment.payment_id}`
  assert.equal(Number(lateEvents.count),1)

  const replacementSession=await request('POST','/v1/refunds/'+replacementRefund.refund_id+'/checkout-sessions',apiKey,{},201)
  const replacementToken=new URL(replacementSession.checkout_url).hash.slice(1)
  const replacementPath='/v1/refund-checkout-sessions/'+replacementSession.checkout_session_id
  const replacementModel=await request('GET',replacementPath,replacementToken)
  const replacementProof=await recipient.signMessage({message:replacementModel.wallet_challenge})
  await request('POST',replacementPath+'/transaction-requests',replacementToken,{wallet:recipient.address,wallet_proof:replacementProof},202)
  await worker.tick()
  const replacement=await request('POST',replacementPath+'/transaction-requests',replacementToken,{wallet:recipient.address,wallet_proof:replacementProof})
  const replacementHash=await wallet(recipient).sendTransaction({to:replacement.transaction.to,data:replacement.transaction.data,
    nonce:Number(replacement.transaction.nonce),value:0n})
  await request('POST',replacementPath+'/transaction-candidates',replacementToken,{tx_hash:replacementHash,wallet_proof:await associate(replacementModel,replacementHash)},201)
  const includedRefund=await rpc.waitForTransactionReceipt({hash:replacementHash})
  let failLookup=true, conflictingCall=true, pendingLogs=includedRefund.logs
  const notFinalized=buildRelayer({sql:runtime,config,box},{getRpc:()=>({
    ...rpc,
    getTransaction:async options=>{
      if(options.hash!==replacementHash)return rpc.getTransaction(options)
      if(failLookup)throw Error('transaction lookup unavailable')
      return conflictingCall?{...await rpc.getTransaction(options),input:'0x'}:rpc.getTransaction(options)
    },
    getTransactionReceipt:async options=>options.hash===replacementHash
      ?{...includedRefund,logs:pendingLogs}:rpc.getTransactionReceipt(options),
    getBlock:async options=>options.blockTag==='finalized'
      ?rpc.getBlock({blockNumber:includedRefund.blockNumber-1n}):rpc.getBlock(options),
  })})
  await notFinalized.processRefundQueue()
  assert.equal((await request('GET','/v1/refunds/'+replacementRefund.refund_id,apiKey)).status,'submitted')
  assert.equal((await sql`select 1 from refund_reconciliation_blocks where refund_id=${replacementRefund.refund_id}`).length,1)
  failLookup=false
  await sql`update refund_transaction_submissions set checked_at=null where tx_hash=${replacementHash}`
  await notFinalized.processRefundQueue()
  assert.equal((await request('GET','/v1/refunds/'+replacementRefund.refund_id,apiKey)).status,'submitted')
  conflictingCall=false
  await sql`update refund_transaction_submissions set checked_at=null where tx_hash=${replacementHash}`
  await notFinalized.processRefundQueue()
  assert.equal((await request('GET','/v1/refunds/'+replacementRefund.refund_id,apiKey)).status,'confirming')
  const [pendingRefund]=await sql`select transfer_keys from settlement_unconfirmed_payouts
    where tx_hash=${replacementHash} and block_hash=${includedRefund.blockHash}`
  assert.equal(pendingRefund.transfer_keys.length,1)
  const [verified]=await sql`select verified_sender,verified_nonce from refund_transaction_submissions
    where tx_hash=${replacementHash}`
  assert.equal(verified.verified_sender,recipient.address.toLowerCase())
  assert.equal(Number(verified.verified_nonce),Number(replacement.transaction.nonce))
  await sql`update refund_transaction_submissions set checked_at=null where tx_hash=${replacementHash}`
  // Simulate a recovery candidate first observed after the wallet slot was released.
  await sql`delete from settlement_unconfirmed_payouts where tx_hash=${replacementHash}`
  await sql`update refunds set status='recovery_required',recovery_checked_at=now() where id=${replacementRefund.refund_id}`
  await notFinalized.processRefundQueue()
  assert.equal((await request('GET','/v1/refunds/'+replacementRefund.refund_id,apiKey)).status,'recovery_required')
  const [recovered]=await sql`select transfer_keys from settlement_unconfirmed_payouts
    where tx_hash=${replacementHash} and block_hash=${includedRefund.blockHash}`
  assert.deepEqual(recovered.transfer_keys,pendingRefund.transfer_keys)
  await sql`update refund_transaction_submissions set checked_at=null where tx_hash=${replacementHash}`
  const extra={...includedRefund.logs[0],logIndex:includedRefund.logs[0].logIndex+1,
    data:'0x'+(BigInt(replacementRefund.amount)+1n).toString(16).padStart(64,'0')}
  pendingLogs=[...includedRefund.logs,extra]
  await notFinalized.processRefundQueue()
  const [pendingConflict]=await sql`select transfer_keys from settlement_unconfirmed_payouts where tx_hash=${replacementHash}`
  assert.equal(pendingConflict.transfer_keys.length,2)
  assert.equal((await request('GET','/v1/refunds/'+replacementRefund.refund_id,apiKey)).status,'recovery_required')
  await sql`update settlement_unconfirmed_payouts set transfer_keys=${pendingRefund.transfer_keys}::text[] where tx_hash=${replacementHash}`
  await sql`update refund_transaction_submissions set checked_at=null where tx_hash=${replacementHash}`
  const orphanHash='0x'+'ef'.repeat(32)
  const orphanBlockHash='0x'+'a9'.repeat(32)
  await request('POST',replacementPath+'/transaction-candidates',replacementToken,{
    tx_hash:orphanHash,wallet_proof:await associate(replacementModel,orphanHash),
  },201)
  await rpc.request({method:'anvil_mine',params:['0xa50']})
  const canonicalRefundReceipt=await rpc.getTransactionReceipt({hash:replacementHash})
  const canonicalRefundTransaction=await rpc.getTransaction({hash:replacementHash})
  const missingHash='0x'+'99'.repeat(32)
  await request('POST',replacementPath+'/transaction-candidates',replacementToken,{
    tx_hash:missingHash,wallet_proof:await associate(replacementModel,missingHash),
  },201)
  await sql`update refund_transaction_submissions set finalized_revert_at=now()
    where refund_id=${replacementRefund.refund_id} and tx_hash=${missingHash}`
  await sql`update refunds set observed_transfer_hash=${missingHash},observed_transfer_log_index=0,
    observed_transfer_block_hash=${orphanBlockHash},observed_transfer_block_number=${String(canonicalRefundReceipt.blockNumber)}
    where id=${replacementRefund.refund_id}`
  let hideOrphanReceipt=false
  const orphanWorker=buildRelayer({sql:runtime,config,box},{getRpc:()=>({
    ...rpc,
    getTransactionReceipt:async options=>options.hash===orphanHash&&!hideOrphanReceipt
      ?{...canonicalRefundReceipt,transactionHash:orphanHash,blockHash:orphanBlockHash,logs:[]}
      :rpc.getTransactionReceipt(options),
    getTransaction:async options=>{
      if(options.hash===orphanHash)throw Object.assign(Error('orphan transaction pruned'),{name:'TransactionNotFoundError'})
      if(options.hash===missingHash)return {...canonicalRefundTransaction,hash:missingHash,blockHash:null,blockNumber:null}
      return rpc.getTransaction(options)
    },
    getBlock:async options=>{
      if(options.blockHash===orphanBlockHash)throw Object.assign(Error('orphan block pruned'),{name:'BlockNotFoundError'})
      return rpc.getBlock(options)
    },
  })})
  const missingLogWorker=buildRelayer({sql:runtime,config,box},{getRpc:()=>({
    ...rpc,
    getTransactionReceipt:async options=>options.hash===orphanHash
      ?{...canonicalRefundReceipt,transactionHash:orphanHash,blockHash:orphanBlockHash,logs:[]}
      :rpc.getTransactionReceipt(options),
    getBlock:async options=>{
      if(options.blockHash===orphanBlockHash)throw Object.assign(Error('orphan block pruned'),{name:'BlockNotFoundError'})
      return rpc.getBlock(options)
    },
    getLogs:async options=>(await rpc.getLogs(options)).filter(log=>log.transactionHash!==replacementHash),
  })})
  await sql`update refunds set status='recovery_required',observed_transfer_hash=${orphanHash}
    where id=${replacementRefund.refund_id}`
  await sql`update refund_transaction_submissions set wallet_associated=false,checked_at=null where tx_hash=${replacementHash}`
  await sql`update refund_transaction_submissions set checked_at=now() where tx_hash=${missingHash}`
  await orphanWorker.processRefundQueue()
  assert.equal((await request('GET',replacementPath,replacementToken)).recovered_tx_hash,replacementHash)
  const [retainedOrphan]=await sql`select rejected_at from refund_transaction_submissions where tx_hash=${orphanHash}`
  assert.equal(retainedOrphan.rejected_at,null)
  await sql`update refund_transaction_submissions set replacement_scan_block=${String(canonicalRefundReceipt.blockNumber)},
    replacement_scan_hash=${canonicalRefundReceipt.blockHash},replacement_payout_seen=true,
    scan_target_block=${String(canonicalRefundReceipt.blockNumber)},scan_target_hash=${canonicalRefundReceipt.blockHash},
    scan_continue_at=now() where refund_id=${replacementRefund.refund_id} and tx_hash in (${replacementHash},${orphanHash})`
  await request('POST',replacementPath+'/transaction-candidates',replacementToken,{
    tx_hash:replacementHash,wallet_proof:await associate(replacementModel,replacementHash),
  },201)
  const resetScans=await sql`select tx_hash from refund_transaction_submissions where refund_id=${replacementRefund.refund_id}
    and tx_hash in (${replacementHash},${orphanHash}) and replacement_scan_block is null and replacement_scan_hash is null
    and not replacement_payout_seen and scan_target_block is null and scan_target_hash is null and scan_continue_at is null`
  assert.equal(resetScans.length,2)
  const associatedReplacement=await request('GET',replacementPath,replacementToken)
  assert.equal(associatedReplacement.recovered_tx_hash,undefined)
  assert.equal(associatedReplacement.reconciliation_pending,true)
  await sql`update refunds set observed_transfer_hash=${missingHash} where id=${replacementRefund.refund_id}`
  await sql`update refund_transaction_submissions set checked_at=null,replacement_scan_block=null,replacement_scan_hash=null,
    replacement_payout_seen=false where refund_id=${replacementRefund.refund_id}`
  await missingLogWorker.processRefundQueue()
  const [incompleteScan]=await sql`select replacement_scan_block,orphan_observed
    from refund_transaction_submissions where tx_hash=${orphanHash}`
  assert.equal(incompleteScan.replacement_scan_block,null)
  assert.equal(incompleteScan.orphan_observed,true)
  const skippedPayoutHead=await rpc.getBlock({blockTag:'finalized'})
  await sql`update refund_transaction_submissions set replacement_hash=${replacementHash},
    replacement_block_hash=${canonicalRefundReceipt.blockHash},replacement_scan_block=${String(skippedPayoutHead.number)},
    replacement_scan_hash=${skippedPayoutHead.hash},replacement_payout_seen=false where tx_hash=${orphanHash}`
  hideOrphanReceipt=true
  await sql`update refund_transaction_submissions set checked_at=null
    where refund_id=${replacementRefund.refund_id} and rejected_at is null`
  await orphanWorker.processRefundQueue()
  const [partialReplacementScan]=await sql`select replacement_scan_block,rejected_at from refund_transaction_submissions
    where refund_id=${replacementRefund.refund_id} and tx_hash=${orphanHash}`
  assert.ok(partialReplacementScan.replacement_scan_block)
  assert.equal(partialReplacementScan.rejected_at,null)
  await orphanWorker.processRefundQueue()
  const [retiredOrphan]=await sql`select rejected_at from refund_transaction_submissions
    where refund_id=${replacementRefund.refund_id} and tx_hash=${orphanHash}`
  assert.ok(retiredOrphan.rejected_at)
  const [retiredMissing]=await sql`select rejected_at from refund_transaction_submissions
    where refund_id=${replacementRefund.refund_id} and tx_hash=${missingHash}`
  assert.ok(retiredMissing.rejected_at)
  const [replacementAssociation]=await sql`update refund_transaction_submissions set checked_at=null
    where tx_hash=${replacementHash} returning wallet_associated,rejected_at`
  assert.deepEqual({...replacementAssociation},{wallet_associated:true,rejected_at:null})
  await orphanWorker.processRefundQueue()
  const [replacementEvent]=await sql`select body from outbox_events where entity_id=${replacementRefund.refund_id}`
  assert.equal(replacementEvent.body.confirmed_refund_amount,payment.amount)

  const [budget]=await sql`select count(*) total from direct_gas_reservations where chain_id=31337 and integration_id='registry'`
  assert.equal(Number(budget.total),4)

  const partialRefund=await request('POST',fallbackPath+'/refunds',apiKey,{amount:'2000000000000000',reason:'different payout check'},201)
  const waitingSibling=await request('POST',fallbackPath+'/refunds',apiKey,{amount:'4000000000000000',reason:'previous refund'},201)
  const siblingSession=await request('POST','/v1/refunds/'+waitingSibling.refund_id+'/checkout-sessions',apiKey,{},201)
  const siblingToken=new URL(siblingSession.checkout_url).hash.slice(1)
  const siblingPath='/v1/refund-checkout-sessions/'+siblingSession.checkout_session_id
  const siblingModel=await request('GET',siblingPath,siblingToken)
  const siblingProof=await recipient.signMessage({message:siblingModel.wallet_challenge})
  const siblingBody={wallet:recipient.address,wallet_proof:siblingProof}
  const partialSession=await request('POST','/v1/refunds/'+partialRefund.refund_id+'/checkout-sessions',apiKey,{},201)
  const partialToken=new URL(partialSession.checkout_url).hash.slice(1)
  const partialPath='/v1/refund-checkout-sessions/'+partialSession.checkout_session_id
  const partialModel=await request('GET',partialPath,partialToken)
  const partialProof=await recipient.signMessage({message:partialModel.wallet_challenge})
  const partialBody={wallet:recipient.address,wallet_proof:partialProof}
  const partialAmount=3000000000000000n
  const spenderApproval=await wallet(recipient).writeContract({address:wbnb,abi:tokenAbi,functionName:'approve',
    args:[relayer.address,partialAmount]})
  await rpc.waitForTransactionReceipt({hash:spenderApproval})
  await rpc.request({method:'anvil_mine',params:['0x50']})
  await request('POST',partialPath+'/transaction-requests',partialToken,partialBody,202)
  await worker.tick()
  await request('POST',partialPath+'/transaction-requests',partialToken,partialBody)
  const partialHash=await wallet(relayer).writeContract({address:wbnb,
    abi:parseAbi(['function transferFrom(address source,address destination,uint256 amount) returns (bool)']),
    functionName:'transferFrom',args:[recipient.address,payer.address,partialAmount]})
  await request('POST',partialPath+'/transaction-candidates',partialToken,{
    tx_hash:partialHash,wallet_proof:await associate(partialModel,partialHash),
  },201)
  const delegated=await rpc.getTransaction({hash:partialHash})
  await sql`update refund_transaction_submissions set submitted_at=now()-interval '31 minutes' where tx_hash=${partialHash}`
  const pendingDelegate=buildRelayer({sql:runtime,config,box},{getRpc:()=>({
    ...rpc,
    getTransactionReceipt:async options=>{
      if(options.hash===partialHash)throw Object.assign(Error('pending'),{name:'TransactionReceiptNotFoundError'})
      return rpc.getTransactionReceipt(options)
    },
    getTransaction:async options=>options.hash===partialHash?{...delegated,blockHash:null,blockNumber:null}:rpc.getTransaction(options),
  })})
  await pendingDelegate.processRefundQueue()
  const [pendingPayout]=await sql`select rejected_at from refund_transaction_submissions where tx_hash=${partialHash}`
  assert.equal(pendingPayout.rejected_at,null)
  await sql`update refund_transaction_submissions set checked_at=null where tx_hash=${partialHash}`
  await rpc.request({method:'anvil_mine',params:['0x50']})
  await worker.tick()
  const partialResult=await request('GET','/v1/refunds/'+partialRefund.refund_id,apiKey)
  assert.equal(partialResult.status,'recovery_required')
  const partialCheckout=await request('GET',partialPath,partialToken)
  assert.equal(partialCheckout.operator_reconciliation_required,true)
  assert.equal(partialCheckout.recovered_tx_hash,undefined)
  assert.equal(partialResult.receipt,null)
  const conflictPayment=await request('GET',fallbackPath,apiKey)
  assert.equal(conflictPayment.refundable_amount,'0')
  assert.equal(conflictPayment.refund_reconciliation_required,true)
  const conflictingRefund=await request('POST',fallbackPath+'/refunds',apiKey,{amount:'1',reason:'conflicting payout'},409)
  assert.equal(conflictingRefund.code,'refund_reconciliation_required')
  await request('POST',siblingPath+'/transaction-requests',siblingToken,siblingBody,202)
  await worker.tick()
  const blockedPreparation=await request('POST',siblingPath+'/transaction-requests',siblingToken,siblingBody,409)
  assert.equal(blockedPreparation.code,'refund_reconciliation_required')
  const [untouchedSibling]=await sql`select status,expected_nonce,first_delivered_at
    from refunds where id=${waitingSibling.refund_id}`
  assert.deepEqual({...untouchedSibling},{status:'requested',expected_nonce:null,first_delivered_at:null})

  const separateNonce=await wallet(recipient).sendTransaction({to:recipient.address,value:0n})
  await rpc.waitForTransactionReceipt({hash:separateNonce})
  await rpc.request({method:'anvil_mine',params:['0x50']})
  const siblingNonce=await rpc.getTransactionCount({address:recipient.address})
  const siblingBlock=String((await rpc.getBlock({blockTag:'finalized'})).number)
  await sql`update refunds set status='awaiting_signature',expected_nonce=${siblingNonce},
    prepared_block=${siblingBlock},prepared_at=now() where id=${waitingSibling.refund_id}`
  await sql`update checkout_chain_checks set observed_at=now(),
    result=${sql.json({nonce:String(siblingNonce),prepared_block:siblingBlock})} where session_id=${siblingSession.checkout_session_id}`
  const blockedDelivery=await request('POST',siblingPath+'/transaction-requests',siblingToken,siblingBody,409)
  assert.equal(blockedDelivery.code,'refund_reconciliation_required')
  const [delivery]=await sql`select first_delivered_at from refunds where id=${waitingSibling.refund_id}`
  assert.equal(delivery.first_delivered_at,null)
  await sql`update refunds set prepared_at=now()-interval '21 minutes' where id=${waitingSibling.refund_id}`
  await worker.tick()

  const otherNonceRefund=await request('POST',late.paymentPath+'/refunds',apiKey,{amount:payment.amount,reason:'wallet changed nonce'},201)
  const otherNonceSession=await request('POST','/v1/refunds/'+otherNonceRefund.refund_id+'/checkout-sessions',apiKey,{},201)
  const otherNoncePath='/v1/refund-checkout-sessions/'+otherNonceSession.checkout_session_id
  const otherNonceToken=new URL(otherNonceSession.checkout_url).hash.slice(1)
  const otherNonceModel=await request('GET',otherNoncePath,otherNonceToken)
  const otherNonceProof=await recipient.signMessage({message:otherNonceModel.wallet_challenge})
  const otherNonceBody={wallet:recipient.address,wallet_proof:otherNonceProof}
  await request('POST',otherNoncePath+'/transaction-requests',otherNonceToken,otherNonceBody,202)
  await worker.tick()
  const otherNonceRequest=await request('POST',otherNoncePath+'/transaction-requests',otherNonceToken,otherNonceBody)
  const reservedRefundNonce=Number(otherNonceRequest.transaction.nonce)
  const cancellationHash=await wallet(recipient).sendTransaction({to:recipient.address,value:0n,nonce:reservedRefundNonce})
  const otherNonceHash=await wallet(recipient).sendTransaction({to:otherNonceRequest.transaction.to,
    data:otherNonceRequest.transaction.data,value:0n,nonce:reservedRefundNonce+1})
  await sql`update refunds set status='recovery_required',recovery_checked_at=null where id=${otherNonceRefund.refund_id}`
  await sql`insert into refund_transaction_submissions(chain_id,refund_id,tx_hash,wallet_associated)
    values(31337,${otherNonceRefund.refund_id},${cancellationHash},false)`
  await rpc.request({method:'anvil_mine',params:['0x50']})
  await worker.tick()
  const [unassociatedCancellation]=await sql`select wallet_associated from refund_transaction_submissions where tx_hash=${cancellationHash}`
  assert.equal(unassociatedCancellation.wallet_associated,false)
  const otherNonceResult=await request('GET','/v1/refunds/'+otherNonceRefund.refund_id,apiKey)
  assert.equal(otherNonceResult.status,'recovery_required')
  assert.equal(otherNonceResult.receipt,null)
  const otherNonceCheckout=await request('GET',otherNoncePath,otherNonceToken)
  assert.equal(otherNonceCheckout.operator_reconciliation_required,true)
  const duplicatePayout=await request('POST',late.paymentPath+'/refunds',apiKey,{amount:'1',reason:'duplicate payout'},409)
  assert.equal(duplicatePayout.code,'refund_reconciliation_required')
  await sql`update refund_transfer_conflicts set resolved_at=now() where refund_id=${otherNonceRefund.refund_id}`
  await sql`update refunds set observed_transfer_hash=null,observed_transfer_log_index=null,
    observed_transfer_conflict=false,observed_transfer_conflict_hash=null,observed_transfer_conflict_log_index=null
    where id=${otherNonceRefund.refund_id}`
  await request('POST',otherNoncePath+'/transaction-candidates',otherNonceToken,{
    tx_hash:otherNonceHash,wallet_proof:await associate(otherNonceModel,otherNonceHash),
  },201)
  const otherReceipt=await rpc.getTransactionReceipt({hash:otherNonceHash})
  const resolvedKey=JSON.stringify([wbnb.toLowerCase(),recipient.address.toLowerCase(),payer.address.toLowerCase(),
    otherReceipt.logs[0].logIndex,otherNonceRefund.amount])
  await sql`insert into settlement_unconfirmed_payouts(chain_id,tx_hash,block_hash,block_number,transfer_keys)
    values(31337,${otherNonceHash},${otherReceipt.blockHash},${String(otherReceipt.blockNumber)},${[resolvedKey]}::text[])`
  await worker.tick()
  const [retiredResolved]=await sql`select rejected_at from refund_transaction_submissions where tx_hash=${otherNonceHash}`
  assert.ok(retiredResolved.rejected_at)
  await sql`delete from settlement_unconfirmed_payouts where tx_hash=${otherNonceHash}`
  const [replayedConflict]=await sql`select observed_transfer_conflict from refunds where id=${otherNonceRefund.refund_id}`
  assert.equal(replayedConflict.observed_transfer_conflict,false)

  const missingWrongNonceLogs=buildRelayer({sql:runtime,config,box},{getRpc:()=>({
    ...rpc,getTransactionReceipt:async options=>{
      const receipt=await rpc.getTransactionReceipt(options)
      return options.hash===otherNonceHash?{...receipt,logs:[]}:receipt
    },
  })})
  await sql`update refund_transaction_submissions set checked_at=null,rejected_at=null,submitted_at=now()-interval '1 day'
    where refund_id=${otherNonceRefund.refund_id} and tx_hash=${otherNonceHash}`
  await missingWrongNonceLogs.processRefundQueue()
  const [missingLogPayout]=await sql`select transfer_keys from settlement_unconfirmed_payouts where tx_hash=${otherNonceHash}`
  assert.ok(missingLogPayout.transfer_keys.some(key=>JSON.parse(key).at(-1)===otherNonceRefund.amount))
  const [unretiredCandidate]=await sql`select rejected_at from refund_transaction_submissions
    where refund_id=${otherNonceRefund.refund_id} and tx_hash=${otherNonceHash}`
  assert.equal(unretiredCandidate.rejected_at,null)
  await sql`delete from settlement_unconfirmed_payouts where tx_hash=${otherNonceHash}`
  await sql`update refund_transaction_submissions set rejected_at=now()
    where refund_id=${otherNonceRefund.refund_id} and tx_hash=${otherNonceHash}`

  const staleConflictHash='0x'+'fa'.repeat(32)
  const [oldResolution]=await sql`update refund_transfer_conflicts set block_hash=${staleConflictHash},transfer_amount=1
    where refund_id=${otherNonceRefund.refund_id} and tx_hash=${otherNonceHash} returning log_index`
  assert.ok(oldResolution)
  await sql`update refund_transaction_submissions set checked_at=null,scanned_through_block=null,scanned_through_hash=null,
      scan_target_block=null,scan_target_hash=null
    where refund_id=${otherNonceRefund.refund_id} and tx_hash=${cancellationHash}`
  await worker.tick()
  const [reopenedConflict]=await sql`select block_hash,transfer_amount,resolved_at from refund_transfer_conflicts
    where refund_id=${otherNonceRefund.refund_id} and tx_hash=${otherNonceHash} and log_index=${oldResolution.log_index}`
  const canonicalOtherNonceReceipt=await rpc.getTransactionReceipt({hash:otherNonceHash})
  assert.equal(reopenedConflict.block_hash,canonicalOtherNonceReceipt.blockHash)
  assert.equal(reopenedConflict.transfer_amount,otherNonceRefund.amount)
  assert.equal(reopenedConflict.resolved_at,null)

  const received=[]
  const webhookSecret=randomBytes(32).toString('hex')
  const server=createServer(async (incoming,response)=>{
    const chunks=[]
    for await (const chunk of incoming)chunks.push(chunk)
    const event=verifyPaymentsEvent({body:Buffer.concat(chunks).toString(),secret:webhookSecret,
      integrationId:incoming.url==='/other'?'other':'registry',signature:incoming.headers['x-payment-signature'],
      timestamp:incoming.headers['x-payment-timestamp'],eventId:incoming.headers['x-payment-event']})
    received.push(event)
    response.writeHead(received.length===1?503:204).end()
  })
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>new Promise(resolve=>server.close(resolve)))
  Object.assign(config.services[0],{webhookUrl:'http://127.0.0.1:'+server.address().port,webhookSecret})
  await worker.publishEvents()
  const firstEvent=received[0]
  assert.ok(firstEvent)
  assert.ok(Number.isFinite(Date.parse(firstEvent.confirmed_at)))
  const [pendingEvent]=await sql`select delivered_at from outbox_events where id=${firstEvent.event_id}`
  assert.equal(pendingEvent.delivered_at,null)
  await sql`update outbox_events set next_attempt=now() where id=${firstEvent.event_id}`
  await worker.publishEvents()
  assert.equal(received.filter(event=>event.event_id===firstEvent.event_id).length,2)
  const [deliveredEvent]=await sql`select delivered_at from outbox_events where id=${firstEvent.event_id}`
  assert.ok(deliveredEvent.delivered_at)

  // A past-due backlog from a failing endpoint must leave room for another merchant.
  Object.assign(config.services[0],{webhookUrl:'http://127.0.0.1:1'})
  Object.assign(config.services[1],{webhookUrl:'http://127.0.0.1:'+server.address().port+'/other',webhookSecret})
  const healthyEventId=randomUUID()
  const healthyEntityId=randomUUID()
  const healthyBody={...firstEvent,event_id:healthyEventId,integration_id:'other'}
  await sql`insert into outbox_events (id,integration_id,event_type,entity_id,body,attempts,next_attempt)
    values (${healthyEventId},'other','payment.confirmed',${healthyEntityId},${sql.json(healthyBody)},0,now())`
  for(let i=0;i<8;i++){
    await sql`insert into outbox_events (id,integration_id,event_type,entity_id,body,attempts,next_attempt)
      values (${randomUUID()},'registry','payment.confirmed',${randomUUID()},${sql.json(firstEvent)},3,now()-interval '1 day')`
  }
  await worker.publishEvents()
  const [healthy]=await sql`select delivered_at from outbox_events where id=${healthyEventId}`
  assert.ok(healthy.delivered_at)
  const [backlog]=await sql`select count(*) filter (where attempts=4 and delivered_at is null
    and next_attempt between now()+interval '6 minutes' and now()+interval '10 minutes') as backed_off,
    count(*) filter (where attempts=3 and next_attempt<now()) as due
    from outbox_events where integration_id='registry'`
  assert.equal(Number(backlog.backed_off),7)
  assert.equal(Number(backlog.due),1)
  delete config.services[0].webhookUrl
  delete config.services[0].webhookSecret
  delete config.services[1].webhookUrl
  delete config.services[1].webhookSecret

  // Losing the process after persisting a candidate does not permanently reserve the nonce.
  const abandoned=await request('POST','/v1/payments',apiKey,{...newPayment,order_id:'abandoned-order'},201)
  const abandonedSession=await request('POST','/v1/payments/'+abandoned.payment_id+'/checkout-sessions',apiKey,{},201)
  const abandonedNonce=await rpc.getTransactionCount({address:relayer.address})
  const abandonedCheckpoint=(await rpc.getBlock({blockTag:'finalized'})).number
  const attemptId=randomUUID()
  await sql.begin(async tx=>{
    const [permit]=await tx`insert into permit_requests (id,session_id,payment_id,chain_id,permit2_address,payer,spender,nonce,deadline)
      values (${randomUUID()},${abandonedSession.checkout_session_id},${abandoned.payment_id},31337,${permit2},
        ${payer.address.toLowerCase()},${profile.relayer},481,1) returning id`
    await tx`update payments set status='processing' where id=${abandoned.payment_id}`
    await tx`insert into payment_attempts (id,payment_id,chain_id,permit_request_id,signature_box,relayer_address,
      relayer_nonce,relayer_nonce_block,calldata_hash,status)
      values (${attemptId},${abandoned.payment_id},31337,${permit.id},${box.seal('fixture')},${profile.relayer},
        ${abandonedNonce},${String(abandonedCheckpoint)},'fixture','signed')`
    await tx`insert into transaction_candidates (chain_id,tx_hash,payment_attempt_id,route) values (31337,${'0x'+'ab'.repeat(32)},${attemptId},'direct')`
  })
  const [saved]=await sql`update transaction_candidates set broadcast_attempted_at=now()
    where payment_attempt_id=${attemptId} returning tx_hash`
  await worker.tick()
  const [retained]=await sql`select status,relayer_nonce from payment_attempts where id=${attemptId}`
  assert.equal(retained.status,'submission_unknown')
  assert.equal(Number(retained.relayer_nonce),abandonedNonce)
  await sql`update transaction_candidates set broadcast_attempted_at=null where tx_hash=${saved.tx_hash}`
  await sql`update payment_attempts set next_check=now() where id=${attemptId}`
  const unavailableRpc=buildRelayer({sql:runtime,config,box},{getRpc:()=>{throw Error('rpc_offline')}})
  await unavailableRpc.processSettlement()
  const [released]=await sql`select status,relayer_nonce from payment_attempts where id=${attemptId}`
  assert.equal(released.status,'failed')
  assert.equal(released.relayer_nonce,null)
  assert.equal((await request('GET','/v1/payments/'+abandoned.payment_id,apiKey)).status,'open')
  await sql`update payments set status='processing' where id=${abandoned.payment_id}`
  await sql`update payment_attempts set status='submission_unknown',relayer_nonce=${abandonedNonce},
    next_check=now() where id=${attemptId}`
  await sql`update transaction_candidates set broadcast_attempted_at=now() where tx_hash=${saved.tx_hash}`
  const canceled=await wallet(relayer).sendTransaction({to:relayer.address,nonce:abandonedNonce,value:0n})
  const cancellationReceipt=await rpc.waitForTransactionReceipt({hash:canceled})
  assert.equal(cancellationReceipt.status,'success')
  await rpc.request({method:'anvil_mine',params:['0x50']})
  let expireReconciliationLease=true
  const orphanedPaymentWorker=buildRelayer({sql:runtime,config,box},{getRpc:()=>({
    ...rpc,
    getTransactionReceipt:async options=>{
      if(options.hash===saved.tx_hash)return {...cancellationReceipt,transactionHash:saved.tx_hash,blockHash:orphanBlockHash}
      if(options.hash===canceled&&expireReconciliationLease) {
        expireReconciliationLease=false
        await sql`update payment_attempts set lease_until=now()-interval '1 second' where id=${attemptId}`
      }
      return rpc.getTransactionReceipt(options)
    },
  })})
  await orphanedPaymentWorker.processSettlement()
  assert.equal((await request('GET','/v1/payments/'+abandoned.payment_id,apiKey)).status,'processing')
  await orphanedPaymentWorker.processSettlement()
  assert.equal((await request('GET','/v1/payments/'+abandoned.payment_id,apiKey)).status,'open')

  const budgetLimited=await authorizePayment('budget-retry-order')
  const budgetWorker=buildRelayer({sql:runtime,config,box},{sign,provider:async()=>({sponsorable:false})})
  for(const cap of ['dailyIntegrationGasBudget','dailyDirectGasBudget']){
    const original=profile[cap]
    profile[cap]='1'
    await budgetWorker.processSettlement()
    profile[cap]=original
    const [waitingForBudget]=await sql`select status,relayer_nonce,next_check>now() as waiting,budget_deferred
      from payment_attempts where id=${budgetLimited.attemptId}`
    assert.deepEqual({...waitingForBudget},{status:'reserved',relayer_nonce:null,waiting:true,budget_deferred:true})
    await sql`update payment_attempts set next_check=now() where id=${budgetLimited.attemptId}`
  }
  await sql`update payment_attempts set next_check=now()+interval '1 minute' where id=${budgetLimited.attemptId}`
  const newlyAdmitted=await authorizePayment('admitted-ahead-of-budget-retry')
  await sql`update payment_attempts set next_check=now()-interval '1 minute' where id=${budgetLimited.attemptId}`
  const priorityCalls=[]
  const priorityWorker=buildRelayer({sql:runtime,config,box},{provider:async()=>({sponsorable:false}),
    sign:async(_context,_profile,input)=>{
      priorityCalls.push(input.attemptId)
      throw Error('simulated signer offline')
    },
  })
  await priorityWorker.processPaymentQueue()
  assert.deepEqual(priorityCalls,[newlyAdmitted.attemptId])
  await sql`update payment_attempts set status='failed',relayer_nonce=null,lease_until=null where id=${newlyAdmitted.attemptId}`
  await sql`update payments set status='failed' where id=${newlyAdmitted.payment.payment_id}`
  const finalizedHead=await rpc.getBlock({blockTag:'finalized'})
  const tooHighNonce=1+await rpc.getTransactionCount({address:profile.relayer,blockTag:'latest'})
  await sql`update payment_attempts set relayer_nonce=${tooHighNonce},relayer_nonce_block=${String(finalizedHead.number)},
    next_check=now() where id=${budgetLimited.attemptId}`
  const nonceWorker=buildRelayer({sql:runtime,config,box},{
    sign:async()=>assert.fail('Unexpected signature for an invalid nonce reservation'),
  })
  await nonceWorker.processSettlement()
  const [invalidated]=await sql`select status,relayer_nonce
    from payment_attempts where id=${budgetLimited.attemptId}`
  assert.deepEqual({...invalidated},{status:'failed',relayer_nonce:null})

  const capacityPayment=await request('POST','/v1/payments',apiKey,{...newPayment,order_id:'budget-capacity-probe'},201)
  const capacitySession=await request('POST','/v1/payments/'+capacityPayment.payment_id+'/checkout-sessions',apiKey,{},201)
  const capacityPath='/v1/checkout-sessions/'+capacitySession.checkout_session_id
  const capacityToken=new URL(capacitySession.checkout_url).hash.slice(1)
  await checkAllowance(capacityPath,capacityToken)
  const [otherMethod]=await sql`insert into integration_payment_methods values('other',31337,${wbnb})
    on conflict do nothing returning integration_id`
  const budgetBacklog=[]
  for(let index=0;index<12;index++){
    const paymentId=randomUUID(), sessionId=randomUUID(), permitId=randomUUID(), attemptId=randomUUID()
    budgetBacklog.push({paymentId,sessionId,permitId,attemptId})
    await sql`insert into payments(id,integration_id,order_id,description,chain_id,profile_version,token_address,amount,
      recipient,status,expires_at) values(${paymentId},'other',${'budget-queue-'+index},'Capacity fixture',31337,1,
      ${wbnb},1,${recipient.address.toLowerCase()},'processing',now()+interval '10 minutes')`
    await sql`insert into checkout_sessions(id,payment_id,token_hash,expires_at)
      values(${sessionId},${paymentId},${sessionId},now()+interval '10 minutes')`
    await sql`insert into permit_requests(id,session_id,payment_id,chain_id,permit2_address,payer,spender,nonce,deadline)
      values(${permitId},${sessionId},${paymentId},31337,${permit2},${payer.address.toLowerCase()},
        ${profile.relayer},${String(2n**210n+BigInt(index))},extract(epoch from now()+interval '10 minutes')::bigint)`
    await sql`insert into payment_attempts(id,payment_id,chain_id,permit_request_id,relayer_address,next_check)
      values(${attemptId},${paymentId},31337,${permitId},${profile.relayer},now()+interval '1 minute')`
  }
  assert.equal((await request('POST',capacityPath+'/permit-requests',capacityToken,{payer_address:payer.address},429)).code,
    'settlement_capacity_unavailable')
  await sql`update payment_attempts set budget_deferred=true where id in ${sql(budgetBacklog.map(item=>item.attemptId))}`
  const availablePermit=await request('POST',capacityPath+'/permit-requests',capacityToken,{payer_address:payer.address},201)
  assert.ok(availablePermit.permit_request_id)
  const [expiredDeferred,ordinary,dueDeferred]=budgetBacklog
  // The previous ordinary claim must give a due budget retry a turn even under load.
  await sql`update payment_attempts set next_check=now()-interval '2 minutes',budget_deferred=false where id=${ordinary.attemptId}`
  await sql`update payment_attempts set next_check=now() where id=${dueDeferred.attemptId}`
  await priorityWorker.processPaymentQueue()
  const [retried]=await sql`select lease_generation from payment_attempts where id=${dueDeferred.attemptId}`
  assert.equal(Number(retried.lease_generation),1)
  await sql`update permit_requests set deadline=extract(epoch from now())::bigint-1 where id=${expiredDeferred.permitId}`
  await sql`update payment_attempts set next_check=now()-interval '1 minute' where id=${expiredDeferred.attemptId}`
  await sql`update payment_attempts set next_check=now(),budget_deferred=false where id=${ordinary.attemptId}`
  await priorityWorker.processPaymentQueue()
  const [expiredResult]=await sql`select status from payment_attempts where id=${expiredDeferred.attemptId}`
  assert.equal(expiredResult.status,'failed')
  await sql`delete from payment_attempts where id in ${sql(budgetBacklog.map(item=>item.attemptId))}`
  await sql`delete from permit_requests where id in ${sql(budgetBacklog.map(item=>item.permitId))}`
  await sql`delete from checkout_sessions where id in ${sql(budgetBacklog.map(item=>item.sessionId))}`
  await sql`delete from payments where id in ${sql(budgetBacklog.map(item=>item.paymentId))}`
  if(otherMethod)await sql`delete from integration_payment_methods where integration_id='other' and chain_id=31337 and token_address=${wbnb}`

  if(runtimeUrl) {
    const environment=migrateEnv(config)
    const weak=new URL(runtimeUrl)
    weak.password='short'
    assert.throws(()=>execFileSync(process.execPath,[decodeURIComponent(migration.pathname)],{
      env:{...environment,DATABASE_URL:weak.toString()},
    }),error=>error.status===1)
    execFileSync(process.execPath,[decodeURIComponent(migration.pathname)],{env:environment})
    execFileSync(process.execPath,[decodeURIComponent(migration.pathname),'--promote'],{env:environment})
    await sql`delete from payment_method_rollout_pauses where integration_id='registry'`
    const incompatible=structuredClone(config)
    incompatible.chains[0].version++
    environment.PAYMENTS_CONFIG_JSON=JSON.stringify(incompatible)
    assert.throws(()=>execFileSync(process.execPath,[decodeURIComponent(migration.pathname)],{env:environment}),error=>
      error.status===1&&error.stderr.toString().includes('outstanding_payments_profile_missing'))
    await sql`insert into payment_method_pauses values ('registry',31337,${wbnb})`
    const stagedProfile=structuredClone(config)
    stagedProfile.chains.push({...structuredClone(stagedProfile.chains[0]),version:2})
    const wrongDecimals=structuredClone(stagedProfile)
    wrongDecimals.chains[1].tokens[0].decimals=6
    assert.throws(()=>execFileSync(process.execPath,[decodeURIComponent(migration.pathname)],{
      env:{...environment,PAYMENTS_CONFIG_JSON:JSON.stringify(wrongDecimals)},
    }),error=>error.status===1&&error.stderr.toString().includes('token_decimals_conflict'))
    execFileSync(process.execPath,[decodeURIComponent(migration.pathname)],{
      env:{...environment,PAYMENTS_CONFIG_JSON:JSON.stringify(stagedProfile)},
    })
    const stagedEnv={...environment,PAYMENTS_CONFIG_JSON:JSON.stringify(stagedProfile)}
    assert.throws(()=>execFileSync(process.execPath,[decodeURIComponent(migration.pathname),'--promote'],{env:stagedEnv}),
      error=>error.status===1&&error.stderr.toString().includes('payments_rollout_profile_not_seeded'))
    await seedConfig(runtime,stagedProfile)
    const [active]=await sql`select version from payments_admin.configured_profiles where chain_id=31337`
    assert.equal(active.version,1)
    await sql`delete from payment_method_pauses where integration_id='registry'`
    assert.throws(()=>execFileSync(process.execPath,[decodeURIComponent(migration.pathname)],{env:stagedEnv}),
      error=>error.status===1&&error.stderr.toString().includes('chain_profile_rollout_requires_payment_method_pause'))
    await sql`insert into payment_method_pauses values ('registry',31337,${wbnb})`
    execFileSync(process.execPath,[decodeURIComponent(migration.pathname),'--promote'],{env:stagedEnv})
    const [promoted]=await sql`select version from payments_admin.configured_profiles where chain_id=31337`
    assert.equal(promoted.version,2)
    execFileSync(process.execPath,[decodeURIComponent(migration.pathname)],{
      env:{...environment,PAYMENTS_CONFIG_JSON:JSON.stringify(config)},
    })
    assert.throws(()=>execFileSync(process.execPath,[decodeURIComponent(migration.pathname),'--promote'],{env:stagedEnv}),
      error=>error.status===1&&error.stderr.toString().includes('payments_rollout_not_staged'))
    execFileSync(process.execPath,[decodeURIComponent(migration.pathname),'--promote'],{
      env:{...environment,PAYMENTS_CONFIG_JSON:JSON.stringify(config)},
    })
    await sql`delete from payment_method_pauses where integration_id='registry'`
    const rotation=structuredClone(config)
    rotation.chains.push({...rotation.chains[0],version:3,relayer:recipient.address.toLowerCase()})
    environment.PAYMENTS_CONFIG_JSON=JSON.stringify(rotation)
    assert.throws(()=>execFileSync(process.execPath,[decodeURIComponent(migration.pathname)],{env:environment}),error=>
      error.status===1&&error.stderr.toString().includes('relayer_rotation_requires_payment_method_pause'))
    await sql`insert into payment_method_pauses values ('registry',31337,${wbnb})`
    assert.throws(()=>execFileSync(process.execPath,[decodeURIComponent(migration.pathname)],{env:environment}),error=>
      error.status===1&&error.stderr.toString().includes('relayer_rotation_requires_drained_payments'))
    await sql`update payments set expires_at=now() where status='open'`
    execFileSync(process.execPath,[decodeURIComponent(migration.pathname)],{env:environment})
    rotation.services[0].methods=[]
    environment.PAYMENTS_CONFIG_JSON=JSON.stringify(rotation)
    await sql`delete from payment_method_pauses where integration_id='registry'`
    const retired=structuredClone(config)
    retired.services[0].methods=[]
    assert.throws(()=>execFileSync(process.execPath,[decodeURIComponent(migration.pathname)],{
      env:{...environment,PAYMENTS_CONFIG_JSON:JSON.stringify(retired)},
    }),error=>error.status===1&&error.stderr.toString().includes('payment_method_removal_requires_pause'))
    await sql`insert into payment_method_pauses values ('registry',31337,${wbnb})`
    execFileSync(process.execPath,[decodeURIComponent(migration.pathname)],{env:environment})
    const [history]=await sql`select count(*) as total from integration_payment_methods where integration_id='registry'`
    assert.equal(Number(history.total),1)
    await sql`delete from payment_method_pauses where integration_id='registry'`
    const renamedToken=structuredClone(config)
    renamedToken.chains[0].tokens[0].symbol='OTHER'
    assert.throws(()=>execFileSync(process.execPath,[decodeURIComponent(migration.pathname)],{
      env:{...environment,PAYMENTS_CONFIG_JSON:JSON.stringify(renamedToken)},
    }),error=>error.status===1&&error.stderr.toString().includes('outstanding_payments_profile_missing'))
    const addedMethod=structuredClone(config)
    addedMethod.services[1].methods.push({chainId:31337,token:wbnb})
    environment.PAYMENTS_CONFIG_JSON=JSON.stringify(addedMethod)
    execFileSync(process.execPath,[decodeURIComponent(migration.pathname)],{env:environment})
    await seedConfig(runtime,addedMethod)
    const [staged]=await sql`select 1 from payment_method_rollout_pauses where integration_id='other'`
    assert.ok(staged)
    await assert.rejects(runtime`update payment_method_rollout_pauses set chain_id=31337 where integration_id='other'`,{code:'42501'})
    const stagedGateway=await buildGateway({sql:runtime,config:addedMethod,box,sessionKey:randomBytes(32).toString('hex')})
    t.after(()=>stagedGateway.close())
    const blockedOrder=await stagedGateway.inject({
      method:'POST',url:'/v1/payments',headers:{authorization:'Bearer '+outsider,'idempotency-key':'staged-method'},
      payload:{...newPayment,order_id:'staged-method'},
    })
    assert.equal(blockedOrder.statusCode,422)
    assert.equal(blockedOrder.json().code,'payment_method_not_supported')
    environment.PAYMENTS_CONFIG_JSON=JSON.stringify(config)
    environment.PAYMENTS_ENCRYPTION_KEY=randomBytes(32).toString('hex')
    assert.throws(()=>execFileSync(process.execPath,[decodeURIComponent(migration.pathname)],{env:environment}),error=>
      error.status===1&&error.stderr.toString().includes('payments_encryption_key_change_requires_rotation'))

    const rolloutEnv=migrateEnv(stagedProfile)
    await sql`insert into payment_method_pauses values ('registry',31337,${wbnb})`
    execFileSync(process.execPath,[decodeURIComponent(migration.pathname)],{env:rolloutEnv})
    execFileSync(process.execPath,[decodeURIComponent(migration.pathname),'--promote'],{env:rolloutEnv})
    await sql`delete from payment_method_pauses where integration_id='registry'`
    const newProfileGateway=await buildGateway({sql:runtime,config:stagedProfile,box,sessionKey:randomBytes(32).toString('hex')})
    t.after(()=>newProfileGateway.close())
    const createOrder=(gateway,order_id)=>gateway.inject({
      method:'POST',url:'/v1/payments',headers:{authorization:'Bearer '+apiKey,'idempotency-key':order_id},
      payload:{...newPayment,order_id},
    })
    const staleProfile=await createOrder(app,'stale-profile-after-promotion')
    assert.equal(staleProfile.statusCode,503,staleProfile.body)
    assert.equal(staleProfile.json().code,'temporarily_unavailable')
    const [staleOrder]=await sql`select id from payments where integration_id='registry' and order_id='stale-profile-after-promotion'`
    assert.equal(staleOrder,undefined)
    const recent=await createOrder(newProfileGateway,'before-rollback')
    assert.equal(recent.statusCode,201,recent.body)
    const [newProfile]=await sql`update payments set expires_at=now() where id=${recent.json().payment_id}
      returning profile_version`
    assert.equal(newProfile.profile_version,2)
    const rollback=structuredClone(stagedProfile)
    rollback.chains.find(profile=>profile.version===1).active=true
    const rollbackEnv=migrateEnv(rollback)
    await sql`insert into payment_method_pauses values ('registry',31337,${wbnb})`
    execFileSync(process.execPath,[decodeURIComponent(migration.pathname)],{env:rollbackEnv})
    execFileSync(process.execPath,[decodeURIComponent(migration.pathname),'--promote'],{env:rollbackEnv})
    await sql`delete from payment_method_pauses where integration_id='registry'`
    const rollbackGateway=await buildGateway({sql:runtime,config:rollback,box,sessionKey:randomBytes(32).toString('hex')})
    t.after(()=>rollbackGateway.close())
    const afterRollback=await createOrder(rollbackGateway,'after-rollback')
    assert.equal(afterRollback.statusCode,201,afterRollback.body)
    const [rolledBackOrder]=await sql`select profile_version from payments where id=${afterRollback.json().payment_id}`
    assert.equal(rolledBackOrder.profile_version,1)
    await sql`delete from payment_method_rollout_pauses where integration_id='other'`
    const retiredMethod=await stagedGateway.inject({
      method:'POST',url:'/v1/payments',headers:{authorization:'Bearer '+outsider,'idempotency-key':'retired-method'},
      payload:{...newPayment,order_id:'retired-method'},
    })
    assert.equal(retiredMethod.statusCode,422,retiredMethod.body)
    assert.equal(retiredMethod.json().code,'payment_method_not_supported')
  }

  const disputed=await authorizePayment('disputed-receipt-order')
  const highEstimate=buildRelayer({sql:runtime,config,box},{sign,provider:async()=>({sponsorable:false}),
    getRpc:()=>({...rpc,estimateGas:async()=>10n**12n})})
  for(let i=0;i<2;i++){
    await highEstimate.processPaymentQueue()
    const [held]=await sql`select broadcast_attempted_at from transaction_candidates where payment_attempt_id=${disputed.attemptId}`
    assert.equal(held.broadcast_attempted_at,null)
    await sql`update payment_attempts set next_check=now() where id=${disputed.attemptId}`
  }
  const directOnly=buildRelayer({sql:runtime,config,box},{sign,provider:async()=>({sponsorable:false})})
  await directOnly.processSettlement()
  const [original]=await sql`select tx_hash from transaction_candidates where payment_attempt_id=${disputed.attemptId} and route='direct'`
  assert.ok(original)
  await rpc.request({method:'anvil_mine',params:['0x50']})
  const canonicalReceipt=await rpc.getTransactionReceipt({hash:original.tx_hash})
  assert.ok(canonicalReceipt.logs.length)
  const provisionalWorker=buildRelayer({sql:runtime,config,box},{getRpc:()=>({
    ...rpc,getBlock:options=>options.blockTag==='finalized'
      ?rpc.getBlock({blockNumber:canonicalReceipt.blockNumber-1n}):rpc.getBlock(options),
  })})
  await sql`update payment_attempts set next_check=now() where id=${disputed.attemptId}`
  await provisionalWorker.processSettlement()
  const [pendingPayment]=await sql`select transfer_keys from settlement_unconfirmed_payouts
    where tx_hash=${original.tx_hash} and block_hash=${canonicalReceipt.blockHash}`
  assert.equal(pendingPayment.transfer_keys.length,1)
  const [pendingPoll]=await sql`select status,next_check<now()+interval '10 seconds' as soon
    from payment_attempts where id=${disputed.attemptId}`
  assert.deepEqual({...pendingPoll},{status:'confirming',soon:true})
  assert.equal((await request('GET',disputed.paymentPath,apiKey)).status,'processing')
  let paymentLogsRead=false
  const incompletePaymentReceipt=buildRelayer({sql:runtime,config,box},{getRpc:()=>({
    ...rpc,
    getLogs:async options=>{
      const logs=await rpc.getLogs(options)
      paymentLogsRead||=logs.some(log=>log.transactionHash===original.tx_hash)
      return logs
    },
    getBlock:async options=>{
      if(paymentLogsRead&&options.blockTag==='finalized')throw Error('finalized checkpoint lookup timed out')
      return rpc.getBlock(options)
    },
    getTransactionReceipt:async options=>options.hash===original.tx_hash
      ?{...canonicalReceipt,logs:[]}:rpc.getTransactionReceipt(options),
  })})
  await sql`update payment_attempts set next_check=now() where id=${disputed.attemptId}`
  await incompletePaymentReceipt.processSettlement()
  assert.equal((await request('GET',disputed.paymentPath,apiKey)).status,'processing')
  const [incompleteHistory]=await sql`select 1 from settlement_receipt_observations where tx_hash=${original.tx_hash}`
  assert.equal(incompleteHistory,undefined)
  assert.equal((await sql`select 1 from settlement_unconfirmed_payouts where tx_hash=${original.tx_hash}`).length,1)
  const contradictedPayout=buildRelayer({sql:runtime,config,box},{getRpc:()=>({
    ...rpc,getTransactionReceipt:async options=>options.hash===original.tx_hash
      ?{...canonicalReceipt,status:'reverted',logs:[]}:rpc.getTransactionReceipt(options),
    getLogs:async options=>(await rpc.getLogs(options)).filter(log=>log.transactionHash!==original.tx_hash),
  })})
  await sql`update payment_attempts set next_check=now() where id=${disputed.attemptId}`
  await contradictedPayout.processSettlement()
  assert.equal((await request('GET',disputed.paymentPath,apiKey)).status,'processing')
  assert.equal((await sql`select 1 from settlement_receipt_observations where tx_hash=${original.tx_hash}`).length,0)
  const receiptFinalityHead=await rpc.getBlock({blockTag:'finalized'})
  assert.ok(receiptFinalityHead.number>canonicalReceipt.blockNumber)
  const missingFinalityHash=buildRelayer({sql:runtime,config,box},{getRpc:()=>({
    ...rpc,getBlock:async options=>options.blockTag==='finalized'||options.blockNumber===receiptFinalityHead.number
      ?{...receiptFinalityHead,hash:null}:rpc.getBlock(options),
  })})
  await sql`update payment_attempts set next_check=now() where id=${disputed.attemptId}`
  await missingFinalityHash.processSettlement()
  assert.equal((await request('GET',disputed.paymentPath,apiKey)).status,'processing')
  const wrongHeight=buildRelayer({sql:runtime,config,box},{getRpc:()=>({
    ...rpc,getBlock:async options=>options.blockNumber===canonicalReceipt.blockNumber
      ?rpc.getBlock({blockNumber:canonicalReceipt.blockNumber-1n}):rpc.getBlock(options),
  })})
  await sql`update payment_attempts set next_check=now() where id=${disputed.attemptId}`
  await wrongHeight.processSettlement()
  assert.equal((await request('GET',disputed.paymentPath,apiKey)).status,'processing')
  const inconsistentRevert=buildRelayer({sql:runtime,config,box},{getRpc:()=>({
    ...rpc,getTransactionReceipt:async options=>options.hash===original.tx_hash
      ?{...canonicalReceipt,status:'reverted',logs:canonicalReceipt.logs.map(log=>({...log,address:recipient.address}))}
      :rpc.getTransactionReceipt(options),
  })})
  await sql`update payment_attempts set next_check=now() where id=${disputed.attemptId}`
  await inconsistentRevert.processSettlement()
  assert.equal((await request('GET',disputed.paymentPath,apiKey)).status,'processing')
  // Set up the independent replacement-block history scenario.
  await sql`delete from settlement_receipt_observations where tx_hash=${original.tx_hash}`
  await sql`delete from settlement_unconfirmed_payouts where tx_hash=${original.tx_hash}`
  const previousReceiptBlock='0x'+'2b'.repeat(32)
  await sql`update transaction_candidates set finalized_receipt_digest='earlier_observation',
    finalized_receipt_block_number=${String(canonicalReceipt.blockNumber)},finalized_receipt_block_hash=${previousReceiptBlock}
    where tx_hash=${original.tx_hash}`
  await sql`insert into settlement_receipt_observations values
    (31337,${original.tx_hash},${previousReceiptBlock},${String(canonicalReceipt.blockNumber)},'earlier_observation',null)`
  const missingSponsoredHash='0x'+'73'.repeat(32)
  await sql`insert into transaction_candidates (chain_id,tx_hash,payment_attempt_id,route)
    values (31337,${missingSponsoredHash},${disputed.attemptId},'sponsored')`
  const disputedPass=async(contradiction,lookupError,alternateCase=false)=>{
    const simulated=buildRelayer({sql:runtime,config,box},{getRpc:()=>({
      ...rpc,
      getLogs:async options=>{
        const logs=await rpc.getLogs(options)
        return contradiction?logs.filter(log=>log.transactionHash!==original.tx_hash):logs
      },
      getBlock:async options=>{
        const block=await rpc.getBlock(options)
        return alternateCase&&options.blockNumber===canonicalReceipt.blockNumber
          ?{...block,hash:'0x'+block.hash.slice(2).toUpperCase()}:block
      },
      getTransactionReceipt:async options=>{
        if(options.hash===missingSponsoredHash&&lookupError)throw Error('rpc unavailable')
        if(options.hash===original.tx_hash&&contradiction)return {...canonicalReceipt,status:'reverted',logs:[]}
        if(options.hash===original.tx_hash&&alternateCase) {
          const upperHex=value=>'0x'+value.slice(2).toUpperCase()
          return {...canonicalReceipt,logs:canonicalReceipt.logs.map(log=>({...log,address:upperHex(log.address),
            topics:log.topics.map(upperHex),data:upperHex(log.data)}))}
        }
        return rpc.getTransactionReceipt(options)
      },
    })})
    await sql`update payment_attempts set next_check=now() where id=${disputed.attemptId}`
    await simulated.processSettlement()
    assert.equal((await request('GET',disputed.paymentPath,apiKey)).status,'processing')
  }
  await disputedPass(false,true)
  await disputedPass(false,true,true)
  const [equivalentReceipt]=await sql`select disputed_at from settlement_receipt_observations
    where tx_hash=${original.tx_hash} and block_hash=${canonicalReceipt.blockHash}`
  assert.equal(equivalentReceipt.disputed_at,null)
  await disputedPass(true,true)
  await disputedPass(false,false,true)
  const [retainedDispute]=await sql`select disputed_at from settlement_receipt_observations
    where tx_hash=${original.tx_hash} and block_hash=${canonicalReceipt.blockHash}`
  assert.ok(retainedDispute.disputed_at)

  const reservedNonce=await rpc.getTransactionCount({address:recipient.address})
  const checkpoint=(await rpc.getBlock({blockTag:'finalized'})).number
  const contestedRefundId=randomUUID()
  await sql`insert into refunds(id,payment_id,chain_id,amount,reason,source_address,status,
    expected_nonce,prepared_block,prepared_at,first_delivered_at)
    values (${contestedRefundId},${payment.payment_id},31337,1,'receipt conflict fixture',
      ${recipient.address.toLowerCase()},'submitted',${reservedNonce},${String(checkpoint)},now(),now())`
  const contestedHash=await wallet(recipient).sendTransaction({
    to:wbnb,nonce:reservedNonce,value:0n,gas:23000n,
    data:encodeFunctionData({abi:tokenAbi,functionName:'transfer',args:[payer.address,1n]}),
  })
  const contestedReceipt=await rpc.waitForTransactionReceipt({hash:contestedHash})
  assert.equal(contestedReceipt.status,'reverted')
  await rpc.request({method:'anvil_mine',params:['0x50']})
  await sql`insert into refund_transaction_submissions (chain_id,tx_hash,refund_id,wallet_associated)
    values (31337,${contestedHash},${contestedRefundId},false)`
  await worker.processRefundQueue()
  const [observedRevert]=await sql`select receipt_digest from settlement_receipt_observations where tx_hash=${contestedHash}`
  assert.ok(observedRevert.receipt_digest)
  await sql`update refund_transaction_submissions set checked_at=null,wallet_associated=true
    where refund_id=${contestedRefundId}`
  const contradictoryRefund=buildRelayer({sql:runtime,config,box},{getRpc:()=>({
    ...rpc,
    getTransactionReceipt:async options=>options.hash===contestedHash
      ?{...contestedReceipt,status:'success',logs:[]}:rpc.getTransactionReceipt(options),
  })})
  await contradictoryRefund.processRefundQueue()
  const [refundDispute]=await sql`select disputed_at from settlement_receipt_observations where tx_hash=${contestedHash}`
  assert.ok(refundDispute.disputed_at)
  const contestedRefund=await request('GET','/v1/refunds/'+contestedRefundId,apiKey)
  assert.equal(contestedRefund.status,'recovery_required')
  assert.equal(contestedRefund.receipt,null)

  const delayedPayment=await request('POST','/v1/payments',apiKey,{...newPayment,order_id:'capacity-quota'},201)
  const delayedSession=await request('POST','/v1/payments/'+delayedPayment.payment_id+'/checkout-sessions',apiKey,{},201)
  const delayedPath='/v1/checkout-sessions/'+delayedSession.checkout_session_id
  const delayedToken=new URL(delayedSession.checkout_url).hash.slice(1)
  const delayedApproval=await wallet(payer).writeContract({
    address:wbnb,abi:tokenAbi,functionName:'approve',args:[permit2,BigInt(delayedPayment.amount)],
  })
  assert.equal((await rpc.waitForTransactionReceipt({hash:delayedApproval})).status,'success')
  await rpc.request({method:'anvil_mine',params:['0x50']})
  await checkAllowance(delayedPath,delayedToken)
  const delayedPermit=await request('POST',delayedPath+'/permit-requests',delayedToken,{payer_address:payer.address},201)
  await sql`update permit_requests set deadline=1 where id=(select permit_request_id from payment_attempts
    where id=${disputed.attemptId})`
  const capacityResult=await request('POST',delayedPath+'/payment-attempts',delayedToken,{
    permit_request_id:delayedPermit.permit_request_id,signature:await payer.signTypedData(delayedPermit.typed_data),
  },429)
  assert.equal(capacityResult.code,'settlement_capacity_unavailable')
  const [charged]=await sql`select signature_checks from checkout_sessions where id=${delayedSession.checkout_session_id}`
  assert.equal(charged.signature_checks,1)
  await sql`update payment_attempts set nonce_consumed_at=now(),next_check=now()+interval '1 day' where id=${disputed.attemptId}`
  const live=await authorizePayment('live-priority-with-reconciliation-backlog')
  const [{next_check:historyDue}]=await sql`update payment_attempts set next_check=now()-interval '1 day'
    where id=${disputed.attemptId} returning next_check`
  await directOnly.processPaymentQueue()
  const [liveCandidate]=await sql`select tx_hash from transaction_candidates where payment_attempt_id=${live.attemptId}`
  assert.ok(liveCandidate)
  const [{next_check:unchangedHistory}]=await sql`select next_check from payment_attempts where id=${disputed.attemptId}`
  assert.equal(unchangedHistory.getTime(),historyDue.getTime())

})

test('bootstrap preserves audit settings under a restricted role creator', {
  skip: !process.env.PAYMENTS_TEST_DATABASE_URL,
}, async t => {
  // Login bootstrap runs on postgres before the restricted database exists.
  const admin = new URL(process.env.PAYMENTS_TEST_DATABASE_URL)
  admin.pathname = '/postgres'
  const sql = db(admin.toString())
  t.after(() => sql.end())
  const login = 'payments_test_' + randomUUID().replaceAll('-', '')
  const creator = login + '_creator'
  const rollback = new Error('roll back test roles')
  await assert.rejects(sql.begin(async tx => {
    await tx`create role ${tx(creator)} createrole nosuperuser`
    await tx`set local log_parameter_max_length = -1`
    await tx`set local log_parameter_max_length_on_error = -1`
    await tx`set local pgaudit.log_parameter = on`
    await tx`set local pgaudit.log = 'ddl,write'`
    await tx`set local role ${tx(creator)}`
    await createLogin(tx, login, randomUUID())
    const [role] = await tx`select rolcanlogin, rolinherit, rolsuper, rolcreaterole
      from pg_roles where rolname = ${login}`
    assert.deepEqual({...role}, {rolcanlogin:true, rolinherit:false, rolsuper:false, rolcreaterole:false})
    const [state] = await tx`select current_setting('pgaudit.log') as audit,
      current_setting('log_parameter_max_length') as params,
      to_regclass('pg_temp.payments_bootstrap') as staging`
    assert.deepEqual({...state}, {audit:'ddl,write', params:'-1', staging:null})
    await assert.rejects(tx.savepoint(sp => createLogin(sp, login, randomUUID())),
      error => error.code === '42710' && error.message === 'Payments login creation failed')
    await tx`reset role`
    await tx`set local pgaudit.log = 'all, -role'`
    await tx`set local role ${tx(creator)}`
    await createLogin(tx, login + '_excluded', randomUUID())
    await tx`reset role`
    await tx`set local pgaudit.log = 'ddl,role'`
    await tx`set local role ${tx(creator)}`
    await assert.rejects(createLogin(tx, login, randomUUID()), /payments_verifier_logging_enabled/)
    throw rollback
  }), error => error === rollback)
  assert.equal((await sql`select 1 from pg_roles where rolname = ${login}`).length, 0)
})
