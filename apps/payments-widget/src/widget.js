import { permitMessage } from './permit-message.js'
import { refundChallenge } from './refund-challenge.js'
import profiles from './checkout-profiles.js'

const $=id=>document.getElementById(id)
const gateway=document.querySelector('meta[name=gateway]').content
const projectId=document.querySelector('meta[name=reown-project-id]').content
const [,mode,sessionId]=location.pathname.split('/')
const refund=mode==='refund'
const base='/v1/'+(refund?'refund-checkout-sessions':'checkout-sessions')+'/'+encodeURIComponent(sessionId)
const tokenKey='payments_session:'+sessionId
const passedToken=location.hash.slice(1)
let token, storageUnavailable=false
try {
  if(passedToken)sessionStorage.setItem(tokenKey,passedToken)
  token=sessionStorage.getItem(tokenKey)
} catch {
  storageUnavailable=true
} finally {
  if(passedToken)history.replaceState(null,'',location.pathname+location.search)
}
let provider, account, model, reown, approvalNeeded, approvalHash, refundProof, lastSubmission, busy=false, halted=false, sessionEnded=false
let approvalStartedAt=0, approvalUnknown=false, approvalRetryReady=false, refreshGeneration=0, suggestedRefundHash
const approvalKey=(holder,chain=model.chain_id)=>'payments_approval:'+sessionId+':'+chain+':'+holder
function restoreApproval() {
  const pending=account&&model?JSON.parse(sessionStorage.getItem(approvalKey(account))??'null'):null
  approvalHash=pending?.hash?.toLowerCase()
  approvalUnknown=Boolean(pending?.unknown)
  approvalRetryReady=false
  approvalStartedAt=pending?.startedAt??0
}
function clearApproval(holder) {
  sessionStorage.removeItem(approvalKey(holder))
  approvalHash=undefined
  approvalUnknown=false
  approvalRetryReady=false
}
const refundScope=()=>[model.chain_id,model.refund_id,model.source_address].join(':')
const cachedRefundKey=()=>'refund_candidate:'+refundScope()
const manualRefundKey=()=>'refund_manual_candidate:'+refundScope()
const walletRefundKey=()=>'refund_wallet_candidate:'+refundScope()
const rememberedRefundHash=()=>sessionStorage.getItem(cachedRefundKey())??sessionStorage.getItem(manualRefundKey())??
  (model?.status==='recovery_required'?sessionStorage.getItem(walletRefundKey()):null)
const refundPreparationMs=100_000
const refundSubmissionKey=()=> 'refund_submission:'+model.chain_id+':'+model.refund_id
function getRefundSubmissionMarker() {
  try{return localStorage.getItem(refundSubmissionKey())}catch{return undefined}
}
function clearRefundSubmissionMarker(key=refundSubmissionKey()) {
  try{localStorage.removeItem(key)}catch{}
}
const refundSubmissionUnknown=(marker=getRefundSubmissionMarker())=>{
  if(marker?.startsWith('preparing:'))return Boolean(model.delivery_recorded)||Date.now()-Number(marker.slice(10))<20_000
  return Boolean(marker)
}
const errors={
  4001:'You declined the wallet request.',
  checkout_session_expired:'This checkout link expired. Ask the merchant for a new link.',
  wallet_required:'Connect your wallet to continue.',
  wallet_missing:'Open this page in a browser with a supported wallet.',
  network_missing:'Add the requested network to your wallet, then try again.',
  wallet_or_network_changed:'Check the wallet and network, then try again.',
  wrong_refund_wallet:'Connect the wallet that received the original payment.',
  settlement_capacity_unavailable:'The payment network is busy. Try again shortly.',
  self_payment:'Connect a different wallet. The receiving wallet cannot pay this checkout.',
  permit_issuance_limit:'This checkout reached its signing limit. Ask the merchant for a new link.',
  wallet_check_limit:'This checkout reached its wallet check limit. Ask the merchant for a new link.',
  allowance_check_limit:'This checkout reached its token allowance check limit. Ask the merchant for a new link.',
  refund_reconciliation_required:'The merchant must reconcile an earlier refund before this refund can continue.',
  signature_check_limit:'This checkout reached its wallet verification limit. Ask the merchant for a new link.',
  permit_expired:'The payment request expired. Sign again to continue.',
  refund_nonce_unavailable:'This wallet already has a pending or submitted transaction. Wait for it or verify the existing refund.',
  refund_storage_unavailable:'This browser cannot save the refund state. Free some browser storage before trying again.',
  refund_hash_storage_unavailable:'The wallet returned a transaction hash. Copy it from the recovery field to verify the refund later.',
  refund_submission_unknown:'The wallet did not return a transaction hash. Check the refund status or verify the hash from your wallet history.',
  refund_retry_registration:'Please retry registration of the saved transaction.',
  refund_wallet_proof_required:'Confirm the refund request in the receiving wallet.',
  approval_required:'Approve token spending before signing this payment.',
  allowance_check_required:'Checking your token allowance. Try again shortly.',
  refund_check_pending:'Checking the refund wallet. Try again shortly.',
  refund_details_mismatch:'The refund authorization does not match this checkout.',
  permit_details_mismatch:'The payment authorization does not match this checkout.',
  wallet_transaction_mismatch:'The transaction details do not match this checkout.',
  refund_delivery_exists:'This refund was already prepared. Verify the transaction or ask the merchant to reconcile the reserved nonce.',
  refund_token_balance_insufficient:'The sending wallet has insufficient tokens for this refund.',
  refund_transfer_unavailable:'The refund transfer could not be simulated.',
  refund_source_unfunded:'Fund the sending wallet with the network gas token, then try again.',
  refund_source_unsupported:'The original receiving wallet cannot send refunds from this widget.',
  invalid_signature:'The wallet signature could not be verified. Try again.',
  refund_not_prepared:'Prepare the refund before submitting its transaction hash.',
  transaction_already_assigned:'This transaction is already linked to another request.',
  invalid_session:'This checkout link is invalid.',
  session_not_found:'This checkout session has expired.',
  payment_not_open:'This payment is no longer open. Check its status before trying again.',
  refund_not_signable:'This refund is already being processed.',
  temporarily_unavailable:'Checkout is temporarily unavailable. Try again shortly.',
}
function checkoutFinished() {
  return ['confirmed','failed','expired','canceled'].includes(model?.status)
}
function message(value,tone='neutral') {
  $('status').textContent=value
  $('status').dataset.tone=tone
}
function displayAmount(value,decimals){
  if(!decimals)return value
  const digits=value.padStart(decimals+1,'0')
  const suffix=digits.slice(-decimals).replace(/0+$/,'')
  return digits.slice(0,-decimals)+(suffix?'.'+suffix:'')
}
async function api(path='',body,key) {
  if(!token) throw Error('invalid_session')
  const headers={Authorization:'Bearer '+token}
  if(body!==undefined) {
    headers['Content-Type']='application/json'
    headers['Idempotency-Key']=key??crypto.randomUUID()
  }
  const response=await fetch(gateway+base+path,{method:body===undefined?'GET':'POST',headers,
    ...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(12000)})
  const result=await response.json().catch(()=>null)
  if(!response.ok) {
    const code=result?.code??'checkout_request_failed'
    if(['invalid_session','session_not_found'].includes(code)) {
      sessionEnded=true
      message(errors[code],'error')
      render()
    }
    throw Object.assign(Error(code),{httpStatus:response.status})
  }
  if(!result)throw Error('checkout_response_invalid')
  return result
}
function renderAddress(id, copyId, address) {
  const field=$(id)
  field.replaceChildren()
  $(copyId).hidden=!address
  if(!address) {
    field.removeAttribute('title')
    field.textContent='Not connected'
    return
  }
  field.title=address
  const visual=document.createElement('span')
  visual.setAttribute('aria-hidden','true')
  visual.textContent=address.slice(0,8)+'…'+address.slice(-4)
  const full=document.createElement('span')
  full.className='visually-hidden'
  full.textContent=address
  field.append(visual,full)
}
function copyAddress(button, getting) {
  const el=$(button)
  let reset
  el.onclick=async()=>{
    const address=getting()
    if(!address)return
    try {
      await navigator.clipboard.writeText(address)
      $('copyStatus').textContent='Wallet address copied.'
      el.textContent='Copied'
    } catch {
      $('copyStatus').textContent='Could not copy the wallet address.'
      el.textContent='Try again'
    }
    clearTimeout(reset)
    reset=setTimeout(()=>{
      el.textContent='Copy'
      $('copyStatus').textContent=''
    },1500)
  }
}
copyAddress('copyDestination',()=>model?.recipient_address)
copyAddress('copyAccount',()=>account)
copyAddress('copySource',()=>model?.source_address)
copyAddress('copyPayment',()=>model?.payment_id)
function render() {
  if(!model)return
  const buttons=['connect','approve','send','register','return']
  buttons.forEach(id=>$(id).disabled=busy||sessionEnded)
  $('heading').textContent=refund?'Refund':'Checkout'
  $('merchant').textContent=model.merchant_name??''
  $('description').textContent=refund?'The refund goes back to the wallet that made the payment.':model.description
  $('total').hidden=false
  $('totalLabel').textContent=refund?'Refund amount':'Total'
  $('amount').textContent=displayAmount(model.amount,model.token_decimals)+' '+model.token_symbol
  $('network').textContent=model.chain_id===56?'BNB Smart Chain':model.chain_id===97?'BNB Smart Chain Testnet':'Chain '+model.chain_id
  renderAddress('destination','copyDestination',model.recipient_address)
  renderAddress('account','copyAccount',account)
  $('refundSource').hidden=!refund
  $('refundPayment').hidden=!refund
  if(refund) {
    renderAddress('source','copySource',model.source_address)
    renderAddress('paymentId','copyPayment',model.payment_id)
  }
  $('facts').hidden=false
  const done=sessionEnded||checkoutFinished()
  const cachedHash=refund?rememberedRefundHash():null
  const marker=refund?getRefundSubmissionMarker():null
  const refundStorageUnavailable=refund&&marker===undefined
  const refundSendUnknown=refund&&(model.delivery_recorded||refundSubmissionUnknown(marker))
  const walletMatches=Boolean(account)&&(!refund||account===model.source_address)
  const reconnect=Boolean(account)&&refund&&!walletMatches&&!reown
  $('connect').hidden=(Boolean(account)&&!reconnect)||done
  $('connect').textContent=reconnect?'Reconnect wallet':'Connect wallet'
  $('manageWallet').hidden=!reown||!account||done
  const mayContinue=walletMatches&&(!halted||(refund&&refundSendUnknown))&&!done&&(refund?['requested','awaiting_signature','recovery_required'].includes(model.status):model.status==='open')
  $('send').hidden=!mayContinue||Boolean(cachedHash)||(refundStorageUnavailable&&!refundSendUnknown)||(!refund&&(approvalNeeded!==false||Boolean(approvalHash)||approvalUnknown))
  $('send').textContent=refund?(refundSendUnknown?'Check refund status':
    model.status==='recovery_required'?'Resume refund':'Send refund'):'Sign payment'
  $('approve').hidden=!mayContinue||refund||approvalNeeded===false
  const approvalWaiting=(approvalHash||approvalUnknown)&&Date.now()-approvalStartedAt<120_000
  $('approve').disabled=busy||sessionEnded||Boolean(approvalWaiting)
  $('approve').textContent=approvalUnknown?(approvalWaiting?'Waiting for approval':approvalRetryReady?'Retry token approval':'Check approval status'):approvalHash?(approvalWaiting?'Waiting for approval':'Check approval status'):
    approvalNeeded===undefined?'Check token allowance':'Approve token spending'
  $('recovery').hidden=!refund||done||(!cachedHash&&!refundSendUnknown&&!model.recovered_tx_hash)
  const suggested=model.recovered_tx_hash??cachedHash
  if(refund&&suggested) {
    $('recovery').open=true
    if(!$('refundHash').value||$('refundHash').value===suggestedRefundHash) {
      $('refundHash').value=suggested
      suggestedRefundHash=suggested
    }
  }
  if(refund) {
    $('register').textContent=cachedHash?'Retry refund registration':'Verify transaction'
    $('register').disabled=busy||sessionEnded||!walletMatches
  }
  $('note').textContent=refundStorageUnavailable&&!done?errors.refund_storage_unavailable:
    refund?'The wallet that received the payment sends the refund and pays the network fee.':
    approvalNeeded===true?'Approve only the amount due. The approval transaction requires a network fee.':''
  const returnLink=$('return')
  returnLink.hidden=sessionEnded||model.status!=='confirmed'||!model.return_url

}
$('return').onclick=()=>act(async()=>{
  const advertised=model?.return_url
  await refresh()
  if(model.status==='confirmed'&&model.return_url&&model.return_url===advertised)location.assign(model.return_url)
  else message('The merchant return link is unavailable.')
})
async function refresh() {
  const generation=++refreshGeneration
  const refreshed=await api()
  if(generation!==refreshGeneration||sessionEnded)return
  const previousStatus=model?.status
  checkoutProfile(refreshed)
  model=refreshed
  if(!refund&&model.status==='open'&&(previousStatus==='processing'||halted)){
    const holder=lastSubmission?.holder??account
    if(holder)sessionStorage.removeItem(permitKey(holder))
    halted=false
    lastSubmission=undefined
    message('The previous payment did not complete. You can try again.')
  }
  if(!refund&&account&&model.status==='open'&&(approvalHash||approvalUnknown||approvalNeeded===undefined))await checkAllowance().catch(()=>{})
  if(generation!==refreshGeneration||sessionEnded)return
  if(refund&&['confirmed','failed','canceled'].includes(model.status)) {
    clearRefundSubmissionMarker()
    sessionStorage.removeItem(cachedRefundKey())
    sessionStorage.removeItem(manualRefundKey())
    sessionStorage.removeItem(walletRefundKey())
  }
  if(model.status==='confirmed'){message(refund?'Refund confirmed.':'Payment confirmed.','success');halted=true}
  else if(model.status==='failed')message('The transaction failed.','error')
  else if(model.status==='expired')message('This payment has expired.')
  else if(model.status==='canceled')message('This refund was canceled.')
  else if(model.status==='recovery_required'){
    if(!rememberedRefundHash())halted=false
    message(model.operator_reconciliation_required?'The observed payout differs from this refund. Contact the merchant to reconcile it.':
      model.reconciliation_pending?'Refund transaction received. Waiting for reconciliation.':'Verify the existing refund transaction.')
  }
  else if(['processing','submitted','confirming'].includes(model.status))message('Waiting for network confirmation.','progress')
  else if(!previousStatus)message(refund?'Connect the sending wallet to continue.':'Connect your wallet to continue.')
  render()
  return true
}
function checkoutProfile(payment=model) {
  const profile=profiles.find(item=>item.chainId===payment.chain_id&&item.version===payment.profile_version)
  const token=profile?.tokens.find(item=>item.address===payment.token_address)
  if(!token||token.decimals!==payment.token_decimals||token.symbol!==payment.token_symbol||profile.permit2!==payment.permit2_address) {
    throw Error('permit_details_mismatch')
  }
  return profile
}
function checkedPermitMessage(input) {
  const profile=checkoutProfile()
  const {nonce,deadline}=input?.message??{}
  const maxUint256=(1n<<256n)-1n
  if(typeof nonce!=='string'||!/^\d{1,78}$/.test(nonce)||BigInt(nonce)>maxUint256||
    typeof deadline!=='string'||!/^\d{1,12}$/.test(deadline)||Number(deadline)>Math.floor(Date.now()/1000)+330||
    !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(model.payment_id))throw Error('permit_details_mismatch')
  if(Number(deadline)<=Math.floor(Date.now()/1000))throw Error('permit_expired')
  const canonical=permitMessage({...model,id:model.payment_id,recipient:model.recipient_address},
    {permit2_address:profile.permit2,spender:profile.relayer,nonce,deadline})
  if(JSON.stringify(input)!==JSON.stringify(canonical))throw Error('permit_details_mismatch')
  return canonical
}
function checkedTokenTransaction(transaction,holder,selector,destination,{nonceRequired=false}={}) {
  checkoutProfile()
  if(!/^0x[0-9a-f]{40}$/i.test(destination)||!/^0x[0-9a-f]{40}$/i.test(model.token_address)) {
    throw Error('wallet_transaction_mismatch')
  }
  const data=selector+destination.slice(2).toLowerCase().padStart(64,'0')+BigInt(model.amount).toString(16).padStart(64,'0')
  const expected={from:holder,to:model.token_address.toLowerCase(),chainId:'0x'+Number(model.chain_id).toString(16),value:'0x0',data}
  if(Object.entries(expected).some(([key,value])=>transaction?.[key]?.toLowerCase()!==value)||
    (nonceRequired&&!/^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(transaction.nonce)))throw Error('wallet_transaction_mismatch')
  return nonceRequired?{...expected,nonce:transaction.nonce}:expected
}
async function ensureWallet() {
  if(!provider||!account)throw Error('wallet_required')
  const expected='0x'+Number(model.chain_id).toString(16)
  if(Number(await provider.request({method:'eth_chainId'}))!==model.chain_id) {
    try {
      if(reown)await reown.switchNetwork()
      else await provider.request({method:'wallet_switchEthereumChain',params:[{chainId:expected}]})
    }
    catch(error){if(error.code===4902)throw Error('network_missing');throw error}
  }
  const [accounts,chain]=await Promise.all([provider.request({method:'eth_accounts'}),provider.request({method:'eth_chainId'})])
  if(accounts[0]?.toLowerCase()!==account||Number(chain)!==model.chain_id)throw Error('wallet_or_network_changed')
  return account
}
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms))
let allowanceCheck
function checkAllowance(holder=account) {
  if(!holder||model?.status!=='open')return Promise.resolve()
  const currentProvider=provider
  const paymentId=model.payment_id
  const pending=approvalHash
  const matches=()=>allowanceCheck===check&&!sessionEnded&&holder===account&&provider===currentProvider&&model.status==='open'&&
    model.payment_id===paymentId&&approvalHash===pending
  if(allowanceCheck?.matches()&&holder===account)return allowanceCheck.result
  const check={matches}
  check.result=(async()=>{
    let result=await api('/allowance-checks',{payer_address:holder,...(pending?{approval_tx_hash:pending}:{})})
    const deadline=Date.now()+30_000
    while(result.status==='queued'&&matches()&&Date.now()<deadline){
      await wait(750)
      if(!matches())return
      result=await api('/allowance-checks/'+encodeURIComponent(result.check_id))
    }
    if(!matches()||result.chain_id!==model.chain_id||result.status!=='complete')return
    approvalNeeded=result.approval_required
    if(approvalUnknown&&!approvalNeeded)clearApproval(holder)
    if(pending&&!approvalNeeded) {
      clearApproval(holder)
      message('Token spending approved.','success')
    } else if(pending===result.approval_tx_hash&&pending&&['reverted','mismatch','mined'].includes(result.approval_status)) {
      clearApproval(holder)
      message(result.approval_status==='mined'?'The transaction did not grant enough allowance.':'Approval failed. Try again.','error')
    }
    return result
  })().finally(()=>{
    if(allowanceCheck===check)allowanceCheck=undefined
  })
  allowanceCheck=check
  return check.result
}
async function act(fn) {
  if(busy||sessionEnded)return
  const startedFinished=checkoutFinished()
  busy=true;render()
  try{await fn()}
  catch(error){
    if(!sessionEnded&&(startedFinished||!checkoutFinished())){
      message(errors[error.code]??errors[error.message]??'The request failed. Try again.','error')
    }
  }
  finally{busy=false;render()}
}
function updateWallet(nextProvider,nextAccount) {
  if(provider===nextProvider&&account===nextAccount?.toLowerCase())return
  allowanceCheck=undefined
  provider=nextProvider
  account=nextAccount?.toLowerCase()
  lastSubmission=refundProof=undefined
  approvalNeeded=undefined
  restoreApproval()
  render()
  if(!account||sessionEnded||checkoutFinished())return
  if(refund&&model?.source_address!==account)message(errors.wrong_refund_wallet,'error')
  else message('Wallet connected.')
  if(!refund&&model?.status==='open')checkAllowance().then(render).catch(()=>{})
}
$('connect').onclick=()=>act(async()=>{
  if(projectId) {
    if(!reown) {
      const {reownWallet}=await import('/wallet-connect.js')
      reown=reownWallet({projectId,chainId:model.chain_id,onWallet:updateWallet})
    }
    await reown.open()
    return
  }
  const injected=window.ethereum??window.bitkeep?.ethereum??window.binancew3w?.ethereum
  if(!injected)throw Error('wallet_missing')
  const accounts=await injected.request({method:'eth_requestAccounts'})
  const firstConnection=provider!==injected
  updateWallet(injected,accounts[0])
  if(firstConnection) {
    injected.on?.('accountsChanged',accounts=>updateWallet(injected,accounts[0]))
    injected.on?.('chainChanged',()=>{
      lastSubmission=undefined
      allowanceCheck=undefined
      approvalNeeded=undefined
      restoreApproval()
      render()
      if(!refund)checkAllowance().then(render).catch(()=>{})
    })
  }
  if(refund&&account!==model.source_address)throw Error('wrong_refund_wallet')
  await ensureWallet()
  if(!refund)await checkAllowance()
})
$('manageWallet').onclick=()=>act(()=>reown.open())
$('approve').onclick=()=>act(async()=>{
  const holder=account
  const currentProvider=provider
  if(!holder||!currentProvider)throw Error('wallet_required')
  const pending=approvalHash
  const lookupOnly=approvalNeeded===undefined||(approvalUnknown&&!approvalRetryReady)
  const allowance=await checkAllowance(holder)
  if(!allowance)throw Error('allowance_check_required')
  if(pending) {
    if(approvalHash===pending&&allowance.approval_tx_hash===pending&&allowance.approval_status==='not_found') {
      clearApproval(holder)
      message('The previous approval was not found. Check your wallet before requesting another approval.')
    }
    return
  }
  if(!allowance.approval_required){message('Your token allowance covers this payment.');return}
  if(lookupOnly) {
    if(approvalUnknown) {
      approvalRetryReady=true
      message('Check your wallet history before retrying. A previous approval could still confirm.')
    }
    return
  }
  const approved=await api('/approval-requests',{payer_address:holder})
  if(holder!==account||currentProvider!==provider||approved.chain_id!==model.chain_id)throw Error('wallet_or_network_changed')
  approvalNeeded=approved.approval_required
  if(!approved.approval_required){message('Your token allowance covers this payment.');return}
  const transaction=approved.transaction
  const connected=await ensureWallet()
  if(connected!==holder||provider!==currentProvider||transaction?.from!==holder||
    Number(transaction.chainId)!==approved.chain_id)throw Error('wallet_or_network_changed')
  if(sessionEnded||model.status!=='open'||Date.parse(model.expires_at)<=Date.now())return
  const checked=checkedTokenTransaction(transaction,holder,'0x095ea7b3',checkoutProfile().permit2)
  const slot=approvalKey(holder,approved.chain_id)
  const startedAt=Date.now()
  sessionStorage.setItem(slot,JSON.stringify({unknown:true,startedAt}))
  approvalUnknown=true
  approvalStartedAt=startedAt
  approvalRetryReady=false
  let submitted
  try {
    submitted=await currentProvider.request({method:'eth_sendTransaction',params:[checked]})
  } catch(error) {
    if([4001,4100,4200].includes(Number(error.code))) {
      sessionStorage.removeItem(slot)
      if(holder===account&&currentProvider===provider)approvalUnknown=false
    }
    throw error
  }
  if(typeof submitted!=='string'||!/^0x[\da-f]{64}$/i.test(submitted))throw Error('allowance_check_required')
  submitted=submitted.toLowerCase()
  sessionStorage.setItem(slot,JSON.stringify({hash:submitted,startedAt}))
  if(holder===account&&currentProvider===provider)approvalUnknown=false
  if(holder!==account||currentProvider!==provider)throw Error('wallet_or_network_changed')
  approvalHash=submitted
  approvalStartedAt=startedAt
  const chain=await currentProvider.request({method:'eth_chainId'})
  if(holder!==account||currentProvider!==provider||Number(chain)!==approved.chain_id)throw Error('wallet_or_network_changed')
  message('Approval submitted. Waiting for the network.','progress')
})
async function proveRefundWallet(holder,currentProvider,txHash) {
  if(holder!==model.source_address)throw Error('wrong_refund_wallet')
  checkoutProfile()
  const ids=[sessionId,model.refund_id]
  if(!ids.every(id=>/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id))||
    !/^0x[\da-f]{40}$/i.test(model.recipient_address)||!/^\d{1,78}$/.test(model.amount)||
    !Number.isFinite(Date.parse(model.expires_at))||Date.parse(model.expires_at)<=Date.now())throw Error('refund_details_mismatch')
  const fields={origin:location.origin,chainId:model.chain_id,refundId:model.refund_id,sessionId:sessionId.toLowerCase(),
    source:model.source_address,recipient:model.recipient_address,token:model.token_address,amount:model.amount,expiresAt:model.expires_at}
  const kind=txHash?'associate':'prepare'
  const declared=txHash?model.wallet_association_challenge:model.wallet_challenge
  if(declared!==refundChallenge(fields,kind))throw Error('refund_details_mismatch')
  const challenge=refundChallenge(fields,kind,txHash)
  if(refundProof?.challenge===challenge&&refundProof.holder===holder)return refundProof.signature
  const hex='0x'+Array.from(new TextEncoder().encode(challenge),byte=>byte.toString(16).padStart(2,'0')).join('')
  const signature=await currentProvider.request({method:'personal_sign',params:[hex,holder]})
  if(holder!==account||currentProvider!==provider)throw Error('wallet_or_network_changed')
  if(typeof signature!=='string'||!/^0x[\da-f]{130}$/i.test(signature))throw Error('refund_wallet_proof_required')
  refundProof={holder,challenge,signature}
  return signature
}
const registrationRetries=new Map()
async function registerRefund(txHash) {
  if(!/^0x[0-9a-f]{64}$/i.test(txHash)||!model.wallet_association_challenge) throw Error('refund_not_prepared')
  if(!model.delivery_recorded&&!refundSubmissionUnknown()&&!sessionStorage.getItem(cachedRefundKey())) {
    throw Error('refund_not_delivered')
  }
  txHash=txHash.toLowerCase()
  const holder=await ensureWallet()
  const walletProof=await proveRefundWallet(holder,provider,txHash)
  if(sessionStorage.getItem(cachedRefundKey())!==txHash) {
    try{sessionStorage.setItem(manualRefundKey(),txHash)}catch{}
  }
  const registrationKey='refund_registration:'+sessionId+':'+txHash
  const requestId=registrationRetries.get(registrationKey)??sessionStorage.getItem(registrationKey)??crypto.randomUUID()
  registrationRetries.set(registrationKey,requestId)
  try{sessionStorage.setItem(registrationKey,requestId)}catch{/* Keep the same key in memory when storage is full. */}
  try {
    await api('/transaction-candidates',{tx_hash:txHash,wallet_proof:walletProof},requestId)
  } catch(error) {
    if(error.message==='refund_wallet_proof_required'&&refundProof?.signature===walletProof)refundProof=undefined
    if(error.httpStatus>=400&&error.httpStatus<500&&![408,429].includes(error.httpStatus)&&
      sessionStorage.getItem(manualRefundKey())===txHash)sessionStorage.removeItem(manualRefundKey())
    throw error
  }
  registrationRetries.delete(registrationKey)
  sessionStorage.removeItem(registrationKey)
  sessionStorage.removeItem(cachedRefundKey())
  sessionStorage.removeItem(manualRefundKey())
  if(sessionStorage.getItem(walletRefundKey())===txHash)sessionStorage.removeItem(walletRefundKey())
  clearRefundSubmissionMarker()
  if($('refundHash').value===txHash)$('refundHash').value=''
  suggestedRefundHash=undefined
  halted=true
  await refresh()
}
$('register').onclick=()=>act(()=>registerRefund($('refundHash').value.trim()))
$('send').onclick=()=>act(async()=>{
  const holder=account, selectedProvider=provider
  if(await ensureWallet()!==holder||provider!==selectedProvider)throw Error('wallet_or_network_changed')
  if(refund) {
    if(holder!==model.source_address)throw Error('wrong_refund_wallet')
    const remembered=rememberedRefundHash()
    if(remembered){await registerRefund(remembered);return}
    if(model.delivery_recorded||refundSubmissionUnknown()) {
      await refresh()
      if(!model.reconciliation_pending&&!model.operator_reconciliation_required&&
        !['confirmed','failed','canceled'].includes(model.status)) {
        $('recovery').open=true
        message('Verify the refund hash from your wallet history. If there is no hash, contact the merchant to reconcile the reserved nonce.')
      }
      return
    }
    const currentProvider=provider
    const walletProof=await proveRefundWallet(holder,currentProvider)
    const requestRefund=()=>api('/transaction-requests',{wallet:holder,wallet_proof:walletProof}).catch(error=>{
      if(error.message==='refund_wallet_proof_required'&&refundProof?.signature===walletProof)refundProof=undefined
      throw error
    })
    const markerKey=refundSubmissionKey()
    if(getRefundSubmissionMarker()===undefined)throw Error('refund_storage_unavailable')
    if(refundSubmissionUnknown())return
    let preparing='preparing:'+Date.now()
    try {
      const probe=walletRefundKey()+':probe'
      sessionStorage.setItem(probe,'0x'+'0'.repeat(64))
      sessionStorage.removeItem(probe)
      localStorage.setItem(markerKey,preparing)
    } catch {
      throw Error('refund_storage_unavailable')
    }
    let prompted=false
    try {
      // Leave room for hash registration under the 45 mutations/minute session limit.
      const until=Date.now()+refundPreparationMs
      let request=await requestRefund()
      while(!request.transaction&&Date.now()<until){
        await wait(2000)
        if(sessionEnded||Date.parse(model.expires_at)<=Date.now())throw Error('checkout_session_expired')
        if(Date.now()>=until)break
        if(holder!==account||currentProvider!==provider)throw Error('wallet_or_network_changed')
        // Refresh only our own marker. A closed tab must still recover after 20 seconds.
        if(getRefundSubmissionMarker()!==preparing)throw Error('refund_submission_unknown')
        preparing='preparing:'+Date.now()
        try{localStorage.setItem(markerKey,preparing)}catch{throw Error('refund_storage_unavailable')}
        request=await requestRefund()
      }
      if(!request.transaction)throw Error('refund_check_pending')
      // Only the gateway can grant one-time delivery, even if another tab began preparing.
      model.delivery_recorded=true
      try{localStorage.setItem(markerKey,'pending')}catch{throw Error('refund_storage_unavailable')}
      preparing='pending'
      const connected=await ensureWallet()
      if(connected!==holder||currentProvider!==provider||request.transaction.from!==holder||
        Number(request.transaction.chainId)!==model.chain_id)throw Error('wallet_or_network_changed')
      const transaction=checkedTokenTransaction(request.transaction,holder,'0xa9059cbb',model.recipient_address,{nonceRequired:true})
      if(sessionEnded||Date.parse(model.expires_at)<=Date.now())throw Error('checkout_session_expired')
      halted=true;render()
      let txHash
      prompted=true
      try{txHash=await currentProvider.request({method:'eth_sendTransaction',params:[transaction]})}
      catch(error){
        if([4001,4100,4200].includes(Number(error.code))) {
          prompted=false
          halted=false
        }
        throw error
      }
      if(typeof txHash!=='string'||!/^0x[\da-f]{64}$/i.test(txHash))throw Error('refund_submission_unknown')
      txHash=txHash.toLowerCase()
      $('refundHash').value=txHash
      suggestedRefundHash=txHash
      try {
        sessionStorage.setItem(cachedRefundKey(),txHash)
        sessionStorage.setItem(walletRefundKey(),txHash)
      } catch {
        throw Error('refund_hash_storage_unavailable')
      }
      await registerRefund(txHash)
    } finally {
      if(!prompted&&getRefundSubmissionMarker()===preparing)clearRefundSubmissionMarker(markerKey)
    }
    return
  }
  const allowance=await checkAllowance(holder)
  if(account!==holder||provider!==selectedProvider)throw Error('wallet_or_network_changed')
  if(!allowance)throw Error('allowance_check_required')
  if(allowance.approval_required)throw Error('approval_required')
  if(!submissionIsCurrent(lastSubmission)) {
    lastSubmission=undefined
    const permit=await checkoutPermit(holder)
    const currentProvider=provider
    if(await ensureWallet()!==holder||currentProvider!==provider)throw Error('wallet_or_network_changed')
    const signed=await currentProvider.request({method:'eth_signTypedData_v4',params:[holder,JSON.stringify(checkedPermitMessage(permit.typed_data))]})
    if(holder!==account||currentProvider!==provider)throw Error('wallet_or_network_changed')
    lastSubmission={holder,provider:currentProvider,deadline:Number(permit.typed_data.message.deadline),
      payload:{permit_request_id:permit.permit_request_id,signature:signed}}
  }
  await submitPayment(lastSubmission)
})
const permitKey=holder=>'payments_permit:'+sessionId+':'+holder
async function checkoutPermit(holder) {
  const key=permitKey(holder)
  const saved=JSON.parse(sessionStorage.getItem(key)??'null')
  if(saved?.permit&&!saved.submissionStarted&&Number(saved.permit.typed_data.message.deadline)>Date.now()/1000)return saved.permit
  const requestKey=saved&&!saved.permit?saved.requestKey:crypto.randomUUID()
  sessionStorage.setItem(key,JSON.stringify({requestKey}))
  try {
    const permit=await api('/permit-requests',{payer_address:holder},requestKey)
    checkedPermitMessage(permit.typed_data)
    sessionStorage.setItem(key,JSON.stringify({requestKey,permit}))
    return permit
  } catch(error) {
    if(['permit_expired','permit_details_mismatch'].includes(error.message)||(error.httpStatus>=400&&error.httpStatus<500&&error.httpStatus!==429))sessionStorage.removeItem(key)
    throw error
  }
}
function submissionIsCurrent(submission) {
  return Boolean(submission&&submission.holder===account&&submission.provider===provider&&submission.deadline>Date.now()/1000)
}
async function submitPayment(submission){
  if(!submissionIsCurrent(submission)){
    lastSubmission=undefined
    throw Error('permit_expired')
  }
  if(submission.verificationLimitReached)throw Error('signature_check_limit')
  submission.retryAt=undefined
  const [accounts,chain]=await Promise.all(['eth_accounts','eth_chainId'].map(method=>submission.provider.request({method})))
  if(lastSubmission!==submission||!submissionIsCurrent(submission)||accounts[0]?.toLowerCase()!==submission.holder||Number(chain)!==model.chain_id) {
    lastSubmission=undefined
    throw Error('wallet_or_network_changed')
  }
  const key=permitKey(submission.holder)
  const saved=JSON.parse(sessionStorage.getItem(key)??'null')
  sessionStorage.setItem(key,JSON.stringify({...saved,submissionStarted:true}))
  try {
    await api('/payment-attempts',submission.payload,submission.payload.permit_request_id)
  } catch(error) {
    if(error.message==='signature_check_limit')submission.verificationLimitReached=true
    else if(error.httpStatus>=400&&error.httpStatus<500&&![408,429].includes(error.httpStatus)) {
      lastSubmission=undefined
      sessionStorage.removeItem(permitKey(submission.holder))
    } else {
      submission.retries=(submission.retries??0)+1
      submission.retryAt=Date.now()+Math.min(60_000,10_000*2**Math.min(submission.retries-1,3))
    }
    throw error
  }
  lastSubmission=undefined
  sessionStorage.removeItem(permitKey(submission.holder))
  halted=true
  await refresh()
}

let initialLoadAttempts=0
async function loadCheckout() {
  initialLoadAttempts++
  try {
    await refresh()
  } catch(error) {
    if(['invalid_session','session_not_found','checkout_session_expired'].includes(error.message)||
      (error.httpStatus>=400&&error.httpStatus<500&&![408,429].includes(error.httpStatus)))sessionEnded=true
    const retrying=!sessionEnded&&initialLoadAttempts<6
    message(retrying?'Checkout is temporarily unavailable. Retrying…':
      errors[error.message]??'Unable to load checkout. Try reopening the link.','error')
  }
}
let polling=!storageUnavailable
if(storageUnavailable) {
  sessionEnded=true
  message('Allow browser storage or free some space, then reopen the original checkout link.','error')
  render()
} else void loadCheckout().finally(()=>{polling=false})
setInterval(async()=>{
  if(polling||sessionEnded||busy||(!model&&initialLoadAttempts>=6)||
    checkoutFinished())return
  polling=true
  try {
    if(!model){await loadCheckout();return}
    const refreshed=await refresh()
    const submission=lastSubmission
    if(refreshed&&model.status==='open'&&submissionIsCurrent(submission)&&!submission.verificationLimitReached&&
      (submission.retries??0)<6&&submission.retryAt!==undefined&&Date.now()>=submission.retryAt)await act(()=>submitPayment(submission))
  } catch {} finally {
    polling=false
  }
},5000)
