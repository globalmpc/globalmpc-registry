import { findChain } from '../../../packages/payments-core/src/chain-profiles.mjs'
import { chromium } from '@playwright/test'
import { build } from 'esbuild'
import { refundChallenge } from '../../../packages/payments-core/src/refund-challenge.mjs'
import { permitMessage } from '../../../packages/payments-core/src/permit-message.mjs'
import { readFileSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
const artifact=resolve(process.env.WIDGET_ARTIFACT??fileURLToPath(new URL('../dist',import.meta.url)),'site')
const csp=readFileSync(resolve(artifact,'_headers'),'utf8').match(/^\s*Content-Security-Policy: (.+)$/m)?.[1]
assert.ok(csp,'Expected the published Content Security Policy')
const session='46c707bb-97f7-403f-8ecc-92f1afbb258d'
const holder='0x'+'11'.repeat(20), recipient='0x'+'22'.repeat(20), token='0x'+'33'.repeat(20)
const refundScope='97:'+session+':'+holder
const origin=process.env.PAYMENTS_PUBLIC_GATEWAY??'https://dev-widget.globalmpc.tech'
// Exercise the real wallet adapter with controlled AppKit callbacks. The
// published bundle and live WalletConnect transport are separate checks.
const reownFixture=await build({
 entryPoints:[fileURLToPath(new URL('../src/reown.js',import.meta.url))],
 bundle:true,write:false,format:'esm',
 plugins:[{name:'browser-appkit-fixture',setup(builder){
  builder.onResolve({filter:/^@reown\/appkit/},({path})=>({path,namespace:'appkit-fixture'}))
  builder.onLoad({filter:/.*/,namespace:'appkit-fixture'},({path})=>{
   const modules={
    '@reown/appkit-adapter-ethers':'export class EthersAdapter {}',
    '@reown/appkit/networks':'export const bsc={id:56}, bscTestnet={id:97}',
    '@reown/appkit':`
     export function createAppKit(settings) {
      if(settings.defaultNetwork.id!==97||!settings.projectId||settings.adapters.length!==1)throw Error('Invalid AppKit settings')
      let address,provider,accountChanged,providerChanged
      return {
       getAccount(namespace) {
        if(namespace!=='eip155')throw Error('Invalid account namespace')
        return {address,isConnected:Boolean(address)}
       },
       getWalletProvider:()=>provider,
       subscribeProviders(callback){providerChanged=callback;return ()=>{providerChanged=undefined}},
       subscribeAccount(callback,namespace){
        if(namespace!=='eip155')throw Error('Invalid subscription namespace')
        accountChanged=callback
        return ()=>{accountChanged=undefined}
       },
       async open({view}){
        if(view!=='Connect')throw Error('Expected wallet connection')
        ;[address]=await window.ethereum.request({method:'eth_requestAccounts'})
        accountChanged()
        provider=window.ethereum
        providerChanged()
       },
       async switchNetwork(network,options){
        if(network.id!==97||!options.throwOnFailure)throw Error('Invalid network switch')
        await provider.request({method:'wallet_switchEthereumChain',params:[{chainId:'0x61'}]})
       }
      }
     }`,
   }
   if(!modules[path])throw Error('Unknown AppKit import '+path)
   return {contents:modules[path],loader:'js'}
  })
 }}],
})
const browser=await chromium.launch({headless:true})
try {
 const html=readFileSync(resolve(artifact,'index.html'),'utf8')
 const walletProject=html.match(/<meta name="reown-project-id" content="([^"]+)"/)?.[1]
 if(process.env.WIDGET_SMOKE_ONLY==='1')assert.match(walletProject??'',/^[0-9a-f]{32}$/i)
 if(walletProject) {
  const {default:policy}=await import(pathToFileURL(resolve(artifact,'checkout-profiles.js')).href)
  const chainId=Number(process.env.WIDGET_EXPECTED_CHAIN_ID??97)
  const profile=findChain({chains:policy},chainId)
  assert.ok(profile?.tokens.length,'The artifact policy must include the deployment chain')
  const token=profile.tokens[0]
  const artifactOrigin=new URL(html.match(/<meta name="gateway" content="([^"]+)"/)?.[1]).origin
  if(process.env.WIDGET_SMOKE_ONLY==='1'||process.env.PAYMENTS_PUBLIC_GATEWAY) {
   assert.equal(artifactOrigin,new URL(origin).origin,'The release artifact must use the expected gateway origin')
  }
  const page=await browser.newPage()
  await page.routeWebSocket('**/*',socket=>socket.close())
  await page.route('**/*',async route=>{
   const url=new URL(route.request().url())
   if(url.origin!==artifactOrigin)return route.abort()
   if(url.pathname==='/v1/checkout-sessions/'+session)return route.fulfill({json:{
    payment_id:session,merchant_name:'Release fixture',description:'Release checkout',
    chain_id:chainId,profile_version:profile.version,permit2_address:profile.permit2,token_address:token.address,
    token_symbol:token.symbol,token_decimals:token.decimals,recipient_address:recipient,amount:'100',status:'open',
   }})
   if(url.pathname==='/checkout/'+session)return route.fulfill({body:html,contentType:'text/html',
    headers:{'Content-Security-Policy':csp}})
   if(!/^\/[a-z-]+\.js$/.test(url.pathname))return route.fulfill({status:404})
   return route.fulfill({body:readFileSync(resolve(artifact,'.'+url.pathname)),contentType:'text/javascript'})
  })
  await page.goto(artifactOrigin+'/checkout/'+session+'#fixture-token')
  await page.getByText('Release checkout',{exact:true}).waitFor()
  await page.getByRole('button',{name:'Connect wallet'}).click()
  await page.getByTestId('w3m-modal-card').waitFor({state:'visible'})
  await page.close()
  console.log('Published Reown wallet picker opened under the generated CSP')
 }
 for(const variant of process.env.WIDGET_SMOKE_ONLY==='1'?[]:['checkout','checkout-reown','refund','refund-rejected','refund-invalid-delivery','refund-malformed-hash','refund-no-storage','refund-success','refund-success-reown','checkout-storage-write','checkout-storage-read','refund-local-storage-denied']) {
  const viaReown=variant.endsWith('-reown')
  const mode=variant.startsWith('refund')?'refund':'checkout'
  const rejectRefund=variant==='refund-rejected', invalidDelivery=variant==='refund-invalid-delivery'
  const successfulRefund=variant.startsWith('refund-success'), malformedRefund=variant==='refund-malformed-hash'
  const noStorage=variant==='refund-no-storage'
  const localStorageDenied=variant==='refund-local-storage-denied'
  const sessionStorageFailure=variant.startsWith('checkout-storage-')?variant.split('-').at(-1):null
  const page=await browser.newPage()
  if(viaReown)await page.clock.install()
  let permits=0, submissions=0, registrations=0, preparations=0, allowAllowanceLookup=false, approvalRequests=0, deliveryRecorded=false, state=mode==='refund'?'awaiting_signature':'open'
  let firstCheckoutLoad=true, refundDeliveryChecks=0, reconciliationPending=false, allowMerchantReturn=false, allowanceGranted=false, invalidRefundChallenge=variant==='refund'
  let allowancePolls=0, initialAllowanceRequests=0, limitedAttemptKey
  const refundExpires=new Date(Date.now()+1200_000).toISOString()
  const fields={origin,chainId:97,refundId:session,sessionId:session,source:holder,recipient,token,amount:'100',expiresAt:refundExpires}
  const challenge=refundChallenge(fields,'prepare')
  const txHash='0x'+'ab'.repeat(32)
  const manualHash='0x'+'cd'.repeat(32)
  const association=refundChallenge(fields,'associate')
  const transferData=selector=>selector+recipient.slice(2).padStart(64,'0')+BigInt(100).toString(16).padStart(64,'0')
  const tx={chainId:'0x61',from:holder,to:token,data:transferData('0xa9059cbb'),value:'0x0',nonce:'0x0'}
  const approvalTx={chainId:'0x61',from:holder,to:token,data:transferData('0x095ea7b3'),value:'0x0'}
  await page.addInitScript(({holder,txHash,manualHash,challenge,association,viaReown,mode,rejectRefund,successfulRefund,malformedRefund,noStorage,sessionStorageFailure,localStorageDenied,tx,approvalTx})=>{
   window.fixtureEvents=[]
   if(noStorage||successfulRefund&&viaReown) {
     const setItem=Storage.prototype.setItem
     Storage.prototype.setItem=function(key,value) {
       if(this===sessionStorage&&key.startsWith('refund_registration:'))throw new DOMException('Storage is full','QuotaExceededError')
       if(noStorage&&this===localStorage&&key.startsWith('refund_submission:'))throw new DOMException('Storage is full','QuotaExceededError')
       return setItem.call(this,key,value)
     }
   }
   if(sessionStorageFailure==='write') {
     const setItem=Storage.prototype.setItem
     Storage.prototype.setItem=function(key,value) {
       if(this===sessionStorage&&key.startsWith('payments_session:'))throw new DOMException('Storage is full','QuotaExceededError')
       return setItem.call(this,key,value)
     }
   }
   if(sessionStorageFailure==='read') {
     Object.defineProperty(window,'sessionStorage',{get(){throw new DOMException('Storage denied','SecurityError')}})
   }
   if(localStorageDenied) {
     Object.defineProperty(window,'localStorage',{get(){throw new DOMException('Storage denied','SecurityError')}})
   }
   window.fixtureAccount=successfulRefund&&!viaReown?'0x'+'55'.repeat(20):holder
   let sends=0, signatures=0, preparationProofs=0, associationProofs=0, chain=viaReown?'0x38':'0x61'
   window.setFixtureChain=value=>{chain=value}
   window.fixtureWalletHandlers={}
   window.ethereum={on(event,listener){window.fixtureWalletHandlers[event]=listener}, async request({method,params}){
     if(method==='eth_accounts'||method==='eth_requestAccounts')return [window.fixtureAccount]
     if(method==='eth_chainId')return chain
     window.fixtureEvents.push(method)
     if(method==='wallet_switchEthereumChain'){chain=params[0].chainId;return null}
     if(method==='eth_signTypedData_v4'){
       const payload=JSON.parse(params[1])
       if(params[0]!==holder || payload.types.EIP712Domain.map(x=>x.name).join(',')!=='name,chainId,verifyingContract') throw Error('Invalid wallet envelope')
       if(++signatures===1)throw Object.assign(Error('signature declined'),{code:4001})
       return '0x'+'ab'.repeat(65)
     }
     if(method==='personal_sign') {
       const raw=Uint8Array.from(params[0].slice(2).match(/../g),hex=>parseInt(hex,16))
       const signed=new TextDecoder().decode(raw)
       if(params[1]!==holder) throw Error('Invalid wallet proof')
       if(signed===challenge) {
         if(successfulRefund&&++preparationProofs===1)return '0x'
         return '0x'+(successfulRefund&&preparationProofs===2?'ee':'cd').repeat(65)
       }
       if([txHash,manualHash].some(hash=>signed===association+'\nTransaction hash: '+hash))return '0x'+(successfulRefund&&++associationProofs===1?'dd':'ef').repeat(65)
       throw Error('Unexpected refund proof')
     }
     if(method==='eth_sendTransaction'){
       const expected=mode==='refund'?tx:approvalTx
       if(Object.entries(expected).some(([key,value])=>params[0][key]!==value))throw Error('Unexpected wallet transaction')
       sends++
       if(malformedRefund)return '0x'
       if(mode==='refund'&&!successfulRefund)throw Object.assign(Error('wallet submission unavailable'),{code:rejectRefund?4001:-32603})
       if(mode==='checkout'&&viaReown&&sends===1)return '0x'
       if(mode==='checkout')window.fixtureApproval=txHash
       return viaReown?'0x'+txHash.slice(2).toUpperCase():txHash
     }
     throw Error('unexpected wallet method '+method)
   }}
  },{holder,txHash,manualHash,challenge,association,viaReown,mode,rejectRefund,successfulRefund,malformedRefund,noStorage,sessionStorageFailure,localStorageDenied,tx,approvalTx})
  let registrationId
  await page.route(origin+'/**', async route=>{
   const path=new URL(route.request().url()).pathname
   if(path.startsWith('/v1/')){
     const data=route.request().postDataJSON()
     if(variant==='checkout'&&path==='/v1/checkout-sessions/'+session&&firstCheckoutLoad) {
       firstCheckoutLoad=false
       return route.fulfill({status:503,json:{code:'temporarily_unavailable'}})
     }
     if(path.endsWith('/allowance-checks')){
       if(!allowAllowanceLookup)return route.fulfill({status:503,json:{code:'temporarily_unavailable'}})
       if(!viaReown&&mode==='checkout'&&allowancePolls<6) {
         initialAllowanceRequests++
         return route.fulfill({status:202,json:{status:'queued',chain_id:97,check_id:session}})
       }
       if(data?.approval_tx_hash===txHash)allowanceGranted=true
       return route.fulfill({json:{status:'complete',chain_id:97,approval_required:!allowanceGranted}})
     }
     if(path.endsWith('/allowance-checks/'+session)){
       const status=++allowancePolls<6?'queued':'complete'
       return route.fulfill({json:{status,chain_id:97,check_id:session,approval_required:true}})
     }
     if(path.endsWith('/approval-requests')){
       approvalRequests++
       return route.fulfill({json:{chain_id:97,approval_required:true,
         transaction:approvalRequests===1?{...approvalTx,data:'0x'}:approvalTx}})
     }
     if(path.endsWith('/permit-requests')){
       permits++
       const typed_data=permitMessage({id:session,chain_id:97,token_address:token,amount:'100',recipient},
         {permit2_address:recipient,spender:permits===1?holder:'0x'+'44'.repeat(20),
           nonce:String(permits),deadline:String(Math.floor(Date.now()/1000)+250)})
       return route.fulfill({json:{permit_request_id:session,typed_data}})
     }
     if(path.endsWith('/payment-attempts')){
       assert.equal(data.signature,'0x'+'ab'.repeat(65))
       if(++submissions===1)return route.fulfill({status:409,json:{code:'permit_expired'}})
       if(submissions===2) {
         limitedAttemptKey=route.request().headers()['idempotency-key']
         return route.fulfill({status:429,json:{code:'settlement_capacity_unavailable'}})
       }
       assert.equal(route.request().headers()['idempotency-key'],limitedAttemptKey)
       state='processing'
       setTimeout(()=>{state='open'},300)
       return route.fulfill({json:{}})
     }
     if(path.endsWith('/transaction-requests')){
       if(successfulRefund&&++preparations===1) {
         assert.equal(data.wallet_proof,'0x'+'ee'.repeat(65))
         return route.fulfill({status:403,json:{code:'refund_wallet_proof_required'}})
       }
       assert.equal(data.wallet_proof,'0x'+'cd'.repeat(65))
       if(deliveryRecorded)return route.fulfill({status:409,json:{code:'refund_delivery_exists'}})
       if(successfulRefund&&++refundDeliveryChecks<=(viaReown?5:1))return route.fulfill({status:202,json:{status:'checking'}})
       if(successfulRefund)await page.evaluate(id=>localStorage.setItem('refund_submission:97:'+id,'preparing:'+Date.now()),session)
       deliveryRecorded=true
       state='awaiting_signature'
       return route.fulfill({json:{transaction:invalidDelivery?{...tx,value:'0x1'}:tx}})
     }
     if(path.endsWith('/transaction-candidates')){
       const key=route.request().headers()['idempotency-key']
       assert.ok(key&&key!==data.tx_hash)
       registrationId??=key
       assert.equal(key,registrationId)
       assert.equal(data.tx_hash,variant==='refund'?manualHash:txHash)
       if(++registrations===1&&successfulRefund) {
         assert.equal(data.wallet_proof,'0x'+'dd'.repeat(65))
         return route.fulfill({status:403,json:{code:'refund_wallet_proof_required'}})
       }
       assert.equal(data.wallet_proof,'0x'+'ef'.repeat(65))
       if(registrations===1)return route.fulfill({status:503,json:{code:'temporarily_unavailable'}})
       state=variant==='refund'?'submitted':'confirmed'
       return route.fulfill({json:{}})
     }
     return route.fulfill({json:{payment_id:session,merchant_name:'Fixture',refund_id:session,delivery_recorded:deliveryRecorded,expires_at:refundExpires,source_address:holder,recipient_address:recipient,
       description:'Fixture',profile_version:1,token_address:token,permit2_address:recipient,token_symbol:'MPC',token_decimals:18,amount:'100',chain_id:97,wallet_challenge:invalidRefundChallenge?'Unrelated wallet login request':challenge,wallet_association_challenge:association,status:state,
       ...(reconciliationPending?{reconciliation_pending:true}:{}),
       ...(allowMerchantReturn?{return_url:origin+'/merchant-return'}:{})}})
   }
   if(viaReown&&path==='/wallet-connect.js')return route.fulfill({body:reownFixture.outputFiles[0].text,contentType:'text/javascript'})
   const filepath=resolve(artifact,path.startsWith('/'+mode+'/')?'index.html':'.'+path)
   if(!filepath.startsWith(artifact+sep))return route.fulfill({status:404})
   try {
    const type=filepath.endsWith('.js')?'text/javascript':filepath.endsWith('.html')?'text/html':filepath.endsWith('.css')?'text/css':'application/octet-stream'
    const body=type==='text/html'
      ?readFileSync(filepath,'utf8').replace(/(<meta name="reown-project-id" content=")([^"]*)"/,
        (_,prefix,project)=>prefix+(viaReown?project||'appkit-test-project':'')+'"')
      :readFileSync(filepath)
    return route.fulfill({body,contentType:type,headers:type==='text/html'?{'Content-Security-Policy':csp}:undefined})
   } catch { return route.fulfill({status:404}) }
  })
  await page.goto(origin+'/'+mode+'/'+session+'#fixture-token')
  if(variant==='checkout')await page.getByText('Checkout is temporarily unavailable. Retrying…').waitFor()
  if(sessionStorageFailure) {
    await page.getByText('Allow browser storage or free some space, then reopen the original checkout link.').waitFor()
    assert.equal(new URL(page.url()).hash,'')
    assert.equal(await page.getByRole('button',{name:'Connect wallet'}).isVisible(),false)
    assert.deepEqual(await page.evaluate(()=>window.fixtureEvents),[])
    await page.close()
    console.log(variant+' browser flow verified')
    continue
  }
  await page.getByRole('button',{name:'Connect wallet'}).click()
  if(localStorageDenied) {
    await page.getByText('This browser cannot save the refund state.',{exact:false}).waitFor()
    assert.equal(await page.getByRole('button',{name:'Send refund'}).isVisible(),false)
    state='recovery_required'
    deliveryRecorded=true
    await page.reload()
    await page.getByRole('button',{name:'Connect wallet'}).click()
    await page.getByText('Verify an existing refund').waitFor()
    reconciliationPending=true
    await page.getByRole('button',{name:'Check refund status'}).click()
    await page.getByText('Refund transaction received. Waiting for reconciliation.').waitFor()
    assert.equal(await page.locator('#recovery').getAttribute('open'),null)
    state='confirmed'
    await page.reload()
    await page.getByText('Refund confirmed.',{exact:true}).waitFor()
    assert.deepEqual(await page.evaluate(()=>window.fixtureEvents),[])
    await page.close()
    console.log(variant+' browser flow verified')
    continue
  }
  if(successfulRefund&&!viaReown) {
    await page.getByText('Connect the wallet that received the original payment.').waitFor()
    assert.equal(await page.getByRole('button',{name:'Send refund'}).isVisible(),false)
    await page.evaluate(address=>{window.fixtureAccount=address},holder)
    await page.getByRole('button',{name:'Reconnect wallet'}).click()
  }
  if(mode==='checkout'){
    const check=page.getByRole('button',{name:'Check token allowance'})
    await check.waitFor()
    await page.waitForFunction(()=>!document.querySelector('#approve').disabled)
    allowAllowanceLookup=true
    await check.click()
    await page.getByRole('button',{name:'Approve token spending'}).waitFor()
    if(!viaReown) {
      assert.equal(initialAllowanceRequests,1)
      assert.equal(allowancePolls,6)
    }
    assert.equal(approvalRequests,0)
    assert.deepEqual(await page.evaluate(()=>window.fixtureEvents),[])
    const approve=page.getByRole('button',{name:'Approve token spending'})
    await approve.click()
    await page.getByText('The transaction details do not match this checkout.').waitFor()
    assert.equal((await page.evaluate(()=>window.fixtureEvents)).includes('eth_sendTransaction'),false)
    await approve.click()
    if(viaReown) {
      await page.getByRole('button',{name:'Waiting for approval'}).waitFor()
      await page.clock.fastForward(121_000)
      await page.getByRole('button',{name:'Check approval status'}).click()
      await page.getByRole('button',{name:'Retry token approval'}).click()
    }
    await page.waitForFunction(hash=>window.fixtureApproval===hash,txHash)
  }
  if(variant==='refund')await page.evaluate(id=>
    localStorage.setItem('refund_submission:97:'+id,'preparing:'+(Date.now()-30_000)),session)
  const send=page.getByRole('button',{name:mode==='refund'?'Send refund':'Sign payment'})
  await send.click()
  if(noStorage) {
    await page.getByText('This browser cannot save the refund state. Free some browser storage before trying again.').waitFor()
    assert.equal(deliveryRecorded,false)
    assert.deepEqual(await page.evaluate(()=>window.fixtureEvents),['personal_sign'])
    await page.close()
    console.log(variant+' browser flow verified')
    continue
  }
  if(variant==='refund') {
    await page.getByText('The refund authorization does not match this checkout.').waitFor()
    assert.deepEqual(await page.evaluate(()=>window.fixtureEvents),[])
    invalidRefundChallenge=false
    await page.waitForResponse(async response=>
      new URL(response.url()).pathname==='/v1/refund-checkout-sessions/'+session&&
      response.ok()&&(await response.json()).wallet_challenge===challenge)
    await send.click()
  }
  if(mode==='checkout'){
    await page.getByText('The payment authorization does not match this checkout.').waitFor()
    assert.equal((await page.evaluate(()=>window.fixtureEvents)).includes('eth_signTypedData_v4'),false)
    await send.click()
    await page.getByText('You declined the wallet request.').waitFor()
    await send.click()
    await page.getByText('The payment request expired. Sign again to continue.').waitFor()
    await send.click()
    await page.getByText('The payment network is busy. Try again shortly.').waitFor()
    if(viaReown) {
      await page.evaluate(()=>window.setFixtureChain('0x38'))
      await page.clock.fastForward(16_000)
      await page.getByText('Check the wallet and network, then try again.').waitFor()
      assert.equal(submissions,2)
      await page.evaluate(()=>window.setFixtureChain('0x61'))
    }
    await send.click()
    await page.getByText('The previous payment did not complete. You can try again.').waitFor({timeout:14000})
    await send.waitFor()
    assert.equal(permits,viaReown?4:3)
    assert.equal(submissions,3)
    assert.deepEqual(await page.evaluate(()=>window.fixtureEvents),[
      ...(viaReown?['wallet_switchEthereumChain','eth_sendTransaction']:[]),'eth_sendTransaction','eth_signTypedData_v4','eth_signTypedData_v4','eth_signTypedData_v4',
      ...(viaReown?['eth_signTypedData_v4']:[]),
    ])
    if(!viaReown) {
      allowMerchantReturn=true
      state='confirmed'
      const returnButton=page.getByRole('button',{name:'Return to merchant'})
      await returnButton.waitFor()
      await page.getByText('Payment confirmed.').waitFor()
      await page.evaluate(()=>window.fixtureWalletHandlers.accountsChanged(['0x'+'55'.repeat(20)]))
      assert.equal(await page.getByText('Payment confirmed.').isVisible(),true)
      allowMerchantReturn=false
      await returnButton.click()
      await page.getByText('The merchant return link is unavailable.').waitFor()
      assert.equal(await returnButton.isVisible(),false)
      assert.equal(new URL(page.url()).pathname,'/checkout/'+session)
    }
  } else {
    if(successfulRefund) {
      const proofRequired=page.getByText('Confirm the refund request in the receiving wallet.')
      await proofRequired.waitFor()
      assert.equal(preparations,0)
      await Promise.all([page.waitForResponse(response=>response.url().endsWith('/transaction-requests')&&response.status()===403),
        send.click()])
      await send.click()
      await page.getByRole('button',{name:'Retry refund registration'}).waitFor()
      await proofRequired.waitFor()
      await page.getByRole('button',{name:'Retry refund registration'}).click()
      await page.getByText('Refund confirmed.').waitFor()
      assert.equal(registrations,2)
      assert.equal(refundDeliveryChecks,viaReown?6:2)
      assert.deepEqual(await page.evaluate(()=>window.fixtureEvents),
        [...(viaReown?['wallet_switchEthereumChain']:[]),'personal_sign','personal_sign','personal_sign','eth_sendTransaction','personal_sign','personal_sign'])
      assert.equal(await page.evaluate(sessionId=>sessionStorage.getItem('refund_candidate:'+sessionId),refundScope),null)
      await page.close()
      console.log(variant+' browser flow verified')
      continue
    }
    if(rejectRefund)await page.getByText('You declined the wallet request.').waitFor()
    else if(invalidDelivery)await page.getByText('The transaction details do not match this checkout.').waitFor()
    else await page.getByRole('button',{name:'Check refund status'}).waitFor()
    assert.deepEqual(await page.evaluate(()=>window.fixtureEvents),
      invalidDelivery?['personal_sign']:['personal_sign','eth_sendTransaction'])
    await page.getByRole('button',{name:'Check refund status'}).waitFor()
    await page.getByText('Verify an existing refund').waitFor()
    await page.reload()
    await page.getByRole('button',{name:'Connect wallet'}).click()
    await page.getByRole('button',{name:'Check refund status'}).click()
    await page.getByText('Verify the refund hash from your wallet history. If there is no hash, contact the merchant to reconcile the reserved nonce.').waitFor()
    assert.deepEqual(await page.evaluate(()=>window.fixtureEvents),[])
    if(rejectRefund||invalidDelivery||malformedRefund) {
      if(malformedRefund)assert.equal(await page.evaluate(id=>sessionStorage.getItem('refund_candidate:'+id),refundScope),null)
      assert.equal(await page.getByRole('button',{name:'Send refund'}).count(),0)
      await page.close()
      console.log(variant+' browser flow verified')
      continue
    }
    await page.evaluate(({session,txHash})=>{
      sessionStorage.setItem('refund_candidate:'+session,txHash)
      sessionStorage.setItem('refund_wallet_candidate:'+session,txHash)
    },{session:refundScope,txHash})
    await page.locator('#refundHash').fill(manualHash)
    await page.getByRole('button',{name:'Verify transaction'}).click()
    await page.waitForFunction(session=>Boolean(sessionStorage.getItem('refund_manual_candidate:'+session)),refundScope)
    await page.getByRole('button',{name:'Retry refund registration'}).waitFor()
    await page.goto(origin+'/refund/24cecb64-8c6f-4278-9bac-28ed55fba737#replacement-token')
    await page.getByRole('button',{name:'Connect wallet'}).click()
    assert.equal(await page.locator('#refundHash').inputValue(),txHash)
    await page.goto(origin+'/refund/'+session)
    await page.getByRole('button',{name:'Connect wallet'}).click()
    assert.equal(await page.locator('#refundHash').inputValue(),txHash)
    await page.locator('#refundHash').fill(manualHash)
    await page.getByRole('button',{name:'Retry refund registration'}).click()
    await page.waitForFunction(id=>sessionStorage.getItem('refund_candidate:'+id)===null,refundScope)
    assert.equal(await page.evaluate(id=>sessionStorage.getItem('refund_wallet_candidate:'+id),refundScope),txHash)
    state='recovery_required'
    await page.getByRole('button',{name:'Retry refund registration'}).waitFor()
    assert.equal(await page.locator('#refundHash').inputValue(),txHash)
    state='confirmed'
    await page.getByText('Refund confirmed.').waitFor()
    assert.deepEqual(await page.evaluate(id=>[sessionStorage.getItem('refund_candidate:'+id),
      sessionStorage.getItem('refund_manual_candidate:'+id),sessionStorage.getItem('refund_wallet_candidate:'+id)],refundScope),
      [null,null,null])
    assert.deepEqual(await page.evaluate(()=>window.fixtureEvents),['personal_sign'])
  }
  console.log(variant+' browser flow verified')
  await page.close()
 }
} finally {await browser.close()}
