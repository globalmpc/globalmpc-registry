import { createHmac, randomUUID } from 'node:crypto'
import { getAbiItem, keccak256, parseEventLogs, parseTransaction, recoverTransactionAddress } from 'viem'
import { calldataDigest, digest, findChain, hasRefundConflict, settlementHasCapacity } from '@mpc/payments-core/config'
import { finalizedReceipt, getClient, inspectReceipt, matchingTransfer, permitData, positiveTokenTransfer, positiveTokenTransfers, refundData, tokenAbi } from '@mpc/payments-core/evm'
import { requestSignature, retryableSigningErrors } from '@mpc/payments-core/signer'

function trace(stage,fields) { console.info(JSON.stringify({stage,...fields})) }
const terminal=['confirmed','failed']
const isHash=value=>typeof value==='string'&&/^0x[0-9a-f]{64}$/i.test(value)
const sameHash=(left,right)=>isHash(left)&&isHash(right)&&left.toLowerCase()===right.toLowerCase()
const replacedHash=(current,previous)=>isHash(current)&&isHash(previous)&&!sameHash(current,previous)
function includesReceipt(block,receipt) {
  return block.number===receipt.blockNumber&&sameHash(block.hash,receipt.blockHash)&&
    Array.isArray(block.transactions)&&block.transactions.some(transaction=>
      sameHash(typeof transaction==='string'?transaction:transaction.hash,receipt.transactionHash))
}
function transfersOutsideEvidence(transfers,evidence) {
  const known=new Set(evidence.map(row=>[row.tx_hash,row.log_index,row.block_hash,row.transfer_amount].join(':')))
  return transfers.filter(log=>!known.has([log.transactionHash,log.logIndex,log.blockHash,log.args.value].join(':')))
}
async function rpcRequest(url,method,params) {
  const response=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json','User-Agent':'GlobalMPC-Registry-Payments/1.0'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),signal:AbortSignal.timeout(5000),redirect:'error'})
  if(!response.ok||!response.body) {
    await response.body?.cancel().catch(()=>{})
    throw Error('provider_unavailable')
  }
  const chunks=[]
  let size=0
  for await(const chunk of response.body) {
    size+=chunk.byteLength
    if(size>64*1024)throw Error('provider_response_too_large')
    chunks.push(chunk)
  }
  const result=JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if(result.error || !('result' in result)) throw Error('provider_rejected_or_unknown')
  return result.result
}
export function buildRelayer(context,{getRpc=getClient,sign=requestSignature,provider=rpcRequest}={}) {
  const {sql,config,box}=context
  async function claim(chainId,historical,budgetDeferred=false) {
    return sql.begin(async tx=>{
      const [row]=await tx`select a.* from payment_attempts a where a.status not in ('confirmed','failed') and a.next_check<=now()
        and (a.nonce_consumed_at is not null)=${historical}
        -- An expired permit needs cleanup even when ordinary traffic never stops.
        and (a.budget_deferred=${budgetDeferred} or (a.budget_deferred and exists(
          select 1 from permit_requests expired where expired.id=a.permit_request_id
            and expired.deadline<=extract(epoch from now())
        )))
        and (${chainId}::bigint is null or a.chain_id=${chainId})
        and (a.lease_until is null or a.lease_until<now())
        and (a.relayer_nonce is not null or not exists(
          select 1 from payment_attempts active where active.chain_id=a.chain_id and active.relayer_address=a.relayer_address
            and active.relayer_nonce is not null and active.status not in ('confirmed','failed') and active.nonce_consumed_at is null
        ) or exists(
          select 1 from permit_requests permit where permit.id=a.permit_request_id
            and permit.deadline<=extract(epoch from now())
        ))
        order by a.next_check,a.id limit 1 for update of a skip locked`
      if(!row) return null
      const [claimed]=await tx`update payment_attempts set lease_generation=lease_generation+1,lease_until=now()+interval '90 seconds'
        where id=${row.id} returning *`
      return claimed
    })
  }
  async function defer(a,status,seconds=status==='reconciling'?60:6) {
    await sql`update payment_attempts set status=coalesce(${status??null},status),
      lease_until=null,next_check=now()+make_interval(secs=>${seconds})
      where id=${a.id} and lease_generation=${a.lease_generation} and lease_until>clock_timestamp()
        and status not in ('confirmed','failed')`
  }
  async function recordOutcome({tx,p,r,a,candidate,receipt,log}) {
    const kind=r?'refund':'payment'
    const item=r??p
    await tx`insert into transfer_evidence(chain_id,tx_hash,log_index,payment_id,refund_id,block_hash,block_number,transfer_amount)
      values(${p.chain_id},${candidate.tx_hash},${log.logIndex},${r?null:p.id},${r?.id??null},${receipt.blockHash},
        ${String(receipt.blockNumber)},${String(log.args.value)})`
    let confirmedRefundAmount, confirmed
    if(r) {
      ;[confirmed]=await tx`update refunds set status='confirmed',confirmed_at=now(),nonce_consumed_at=now()
        where id=${r.id} returning confirmed_at`
      const [total]=await tx`select sum(amount) total from refunds where payment_id=${p.id} and status='confirmed'`
      confirmedRefundAmount=total.total
    } else {
      ;[confirmed]=await tx`update payments set status='confirmed',payer=${log.args.from.toLowerCase()},confirmed_at=now()
        where id=${p.id} returning confirmed_at`
      await tx`update payment_attempts set status='confirmed',signature_box=null where id=${a.id}`
      await tx`update transaction_candidates set raw_box=null where payment_attempt_id=${a.id}`
    }
    const eventId=randomUUID(), eventType=kind+'.confirmed'
    const body={event_id:eventId,type:eventType,order_id:p.order_id,integration_id:p.integration_id,payment_id:p.id,chain_id:Number(p.chain_id),
      amount:item.amount,token_address:p.token_address,tx_hash:candidate.tx_hash,confirmed_at:confirmed.confirmed_at.toISOString(),...(r?{refund_id:r.id,confirmed_refund_amount:confirmedRefundAmount}:{})}
    await tx`insert into outbox_events(id,integration_id,event_type,entity_id,body)
      values(${eventId},${p.integration_id},${eventType},${item.id},${tx.json(body)})`
  }
  async function failPayment(a,p,{releaseNonce=false,reopen=true}={}) {
    await sql.begin(async tx=>{
      const [owned]=await tx`select id from payment_attempts where id=${a.id}
        and lease_generation=${a.lease_generation} and lease_until>clock_timestamp()
        and status not in ('confirmed','failed') for update`
      if(!owned)return
      if(releaseNonce) {
        const [broadcast]=await tx`select 1 from transaction_candidates where payment_attempt_id=${a.id}
          and broadcast_attempted_at is not null limit 1`
        if(broadcast)return
      }
      await tx`update payment_attempts set status='failed',lease_until=null,signature_box=null,
        relayer_nonce=case when ${releaseNonce} then null else relayer_nonce end where id=${a.id}`
      await tx`update transaction_candidates set raw_box=null where payment_attempt_id=${a.id}`
      await tx`update payments set status=case when not ${reopen} then 'failed'
        when expires_at>now() then 'open' else 'expired' end where id=${p.id} and status='processing'`
    })
  }
  // Evaluate expiry after FOR UPDATE has finished waiting for the attempt row.
  function liveSigningLease(tx,a) {
    return tx`with locked as materialized (
      select id,lease_until from payment_attempts where id=${a.id} and lease_generation=${a.lease_generation} for update
    ) select id from locked where lease_until>clock_timestamp()`
  }
  async function renewPaymentLease(attempt) {
    const [owned]=await sql`update payment_attempts set lease_until=clock_timestamp()+interval '90 seconds'
      where id=${attempt.id} and lease_generation=${attempt.lease_generation}
        and lease_until>clock_timestamp() returning id`
    if(!owned)throw Error('payment_lease_lost')
  }
  async function findNonceTransaction(rpc,finalized,address,nonce,fromBlock,attempt,onProgress) {
    const recent=finalized.number>4096n?finalized.number-4096n:0n
    const floor=fromBlock??recent
    let first=floor>recent?floor:recent
    if(first>finalized.number)return null
    let last=finalized.number
    let nextRenewal=0
    if(attempt) {
      await renewPaymentLease(attempt)
      nextRenewal=performance.now()+30_000
    }
    const initialCount=await rpc.getTransactionCount({address,blockNumber:first})
    onProgress?.()
    if(initialCount>nonce) {
      if(first===floor)return null
      last=first
      first=floor
      if(await rpc.getTransactionCount({address,blockNumber:first})>nonce)return null
      onProgress?.()
    }
    while(first<last) {
      if(attempt&&performance.now()>=nextRenewal) {
        await renewPaymentLease(attempt)
        nextRenewal=performance.now()+30_000
      }
      const middle=(first+last)/2n
      const count=await rpc.getTransactionCount({address,blockNumber:middle})
      onProgress?.()
      if(count>nonce)last=middle
      else first=middle+1n
    }
    const block=await rpc.getBlock({blockNumber:first,includeTransactions:true})
    const tx=block.transactions.find(item=>typeof item!=='string'&&item.from.toLowerCase()===address&&item.nonce===nonce)
    return tx&&block.number===first&&sameHash(tx.blockHash,block.hash)?tx:null
  }
  function receiptFingerprint(receipt) {
    return digest(JSON.stringify([receipt.blockHash.toLowerCase(),receipt.status,receipt.logs.map(log=>
      [log.address.toLowerCase(),log.topics.map(topic=>topic.toLowerCase()),log.data.toLowerCase(),log.logIndex])]))
  }
  async function recordReceipt(tx,chainId,hash,receipt) {
    const fingerprint=receiptFingerprint(receipt)
    const [recorded]=await tx`insert into settlement_receipt_observations (chain_id,tx_hash,block_hash,block_number,receipt_digest)
      values (${chainId},${hash},${receipt.blockHash},${String(receipt.blockNumber)},${fingerprint})
      on conflict (chain_id,tx_hash,block_hash) do update
      set disputed_at=coalesce(settlement_receipt_observations.disputed_at,clock_timestamp())
      where settlement_receipt_observations.receipt_digest<>excluded.receipt_digest
        and settlement_receipt_observations.disputed_at is null returning disputed_at`
    return {fingerprint,inserted:Boolean(recorded&&!recorded.disputed_at),markedDisputed:Boolean(recorded?.disputed_at)}
  }
  async function disputedBlocksReplaced(rpc,finalized,disputes) {
    const replaced=await Promise.all(disputes.map(async disputed=>{
      const height=BigInt(disputed.block_number)
      if(height>finalized.number)return false
      const block=await rpc.getBlock({blockNumber:height})
      return block.number===height&&replacedHash(block.hash,disputed.block_hash)
    }))
    return replaced.every(Boolean)
  }
  function payoutTransferKey(log) {
    return JSON.stringify([log.address.toLowerCase(),log.args.from.toLowerCase(),log.args.to.toLowerCase(),
      log.logIndex,String(log.args.value)])
  }
  async function receiptTransferEvidence(rpc,receipt,parties) {
    const blockNumber=receipt.blockNumber
    const reported=positiveTokenTransfers(receipt,parties).map(payoutTransferKey).sort()
    const evidence={matches:false,positive:reported.length>0,keys:reported}
    try {
      const logs=await rpc.getLogs({address:parties.token,event:getAbiItem({abi:tokenAbi,name:'Transfer'}),
        args:{from:parties.from,to:parties.to},fromBlock:blockNumber,toBlock:blockNumber})
      const candidates=logs.filter(log=>sameHash(log.transactionHash,receipt.transactionHash)&&sameHash(log.blockHash,receipt.blockHash))
      const scanned=candidates.filter(log=>validTransferLogs([log],parties,blockNumber,blockNumber)&&log.args.value>0n).map(payoutTransferKey).sort()
      evidence.positive||=scanned.length>0
      evidence.keys=[...new Set([...reported,...scanned])]
      if(!validTransferLogs(logs,parties,blockNumber,blockNumber)||
        logs.some(log=>!sameHash(log.blockHash,receipt.blockHash)))return evidence
      const [block,finalized]=await Promise.all([rpc.getBlock({blockNumber}),rpc.getBlock({blockTag:'finalized'})])
      if(!includesReceipt(block,receipt)||typeof finalized.number!=='bigint'||finalized.number<blockNumber||!isHash(finalized.hash))return evidence
      const checkpoint=await rpc.getBlock({blockNumber:finalized.number})
      if(checkpoint.number!==finalized.number||!sameHash(checkpoint.hash,finalized.hash))return evidence
      evidence.matches=scanned.length===reported.length&&scanned.every((entry,index)=>entry===reported[index])
    } catch {
      return evidence
    }
    return evidence
  }
  async function recordUnconfirmedPayout(tx,chainId,receipt,keys) {
    await tx`insert into settlement_unconfirmed_payouts (chain_id,tx_hash,block_hash,block_number,transfer_keys)
      values(${chainId},${receipt.transactionHash},${receipt.blockHash},${String(receipt.blockNumber)},${keys}::text[])
      on conflict (chain_id,tx_hash,block_hash) do update set transfer_keys=(
        select array_agg(distinct entry) from unnest(settlement_unconfirmed_payouts.transfer_keys||excluded.transfer_keys) as e(entry)
      )`
  }
  function compatiblePayoutObservation(prior,receipt,keys) {
    return prior.tx_hash===receipt.transactionHash&&sameHash(prior.block_hash,receipt.blockHash)&&
      prior.transfer_keys.every(key=>keys.includes(key))
  }
  async function processPayment(a,onProgress) {
    const [p]=await sql`select * from payments where id=${a.payment_id}`
    const [permit]=await sql`select * from permit_requests where id=${a.permit_request_id}`
    const candidates=await sql`select * from transaction_candidates where payment_attempt_id=${a.id} order by route`
    const expired=Number(permit.deadline)<=Date.now()/1000
    if(expired&&!candidates.some(candidate=>candidate.broadcast_attempted_at)) {
      return failPayment(a,p,{releaseNonce:true})
    }
    const profile=findChain(config,p.chain_id,p.profile_version)
    if(!profile) throw Error('chain_config_unavailable')
    const rpc=getRpc(profile)
    if(await rpc.getChainId()!==profile.chainId) throw Error('chain_mismatch')
    let receiptAwaitingFinality=false, orphanedCandidate=false, lookupFailed=false, reverted=false, mismatch=false, ambiguousTransfer=false
    let settled, lastFinalized
    const observations=[], inconclusiveReverts=[], unconfirmedPayouts=[]
    let renewAt=performance.now()+30_000
    const advanceInspection=async()=>{
      onProgress?.()
      if(performance.now()>=renewAt) {
        await renewPaymentLease(a)
        renewAt=performance.now()+30_000
      }
    }
    for(const candidate of candidates) {
      await advanceInspection()
      const checked=await inspectReceipt(rpc,candidate.tx_hash).catch(()=>{
        lookupFailed=true
        return null
      })
      await advanceInspection()
      if(!checked)continue
      const parties={token:p.token_address,from:permit.payer,to:p.recipient,amount:p.amount}
      if(checked.pendingReceipt) {
        const keys=positiveTokenTransfers(checked.pendingReceipt,parties).map(payoutTransferKey)
        if(keys.length)unconfirmedPayouts.push({receipt:checked.pendingReceipt,keys,
          expected:Boolean(matchingTransfer(checked.pendingReceipt,parties))})
      }
      const receipt=checked.receipt
      if(!receipt) {
        if(checked.status==='orphaned')orphanedCandidate=true
        else if(['unfinalized','inconsistent'].includes(checked.status))receiptAwaitingFinality=true
        continue
      }
      const log=matchingTransfer(receipt,parties)
      const evidence=await receiptTransferEvidence(rpc,receipt,parties)
      await advanceInspection()
      if(!evidence?.matches) {
        if(evidence.positive)unconfirmedPayouts.push({receipt,keys:evidence.keys})
        if(receipt.status==='reverted'&&!receipt.logs.length)inconclusiveReverts.push(receipt)
        ambiguousTransfer=true
        trace('payment_receipt_incomplete',{payment_id:p.id,chain_id:profile.chainId})
        continue
      }
      if(!log) {
        if(receipt.status==='reverted'&&!receipt.logs.length&&!evidence.positive)reverted=true
        else if(receipt.status==='success'&&!evidence.positive)mismatch=true
        else ambiguousTransfer=true
        observations.push({candidate,receipt})
        lastFinalized={candidate,receipt}
        trace('payment_receipt_mismatch',{payment_id:p.id,chain_id:profile.chainId})
        continue
      }
      observations.push({candidate,receipt})
      lastFinalized={candidate,receipt}
      settled={candidate,receipt,log,keys:evidence.keys}
    }
    const finalizedCandidates=observations.length
    const observed=await sql.begin(async tx=>{
      const [owned]=await tx`select id,receipt_conflict_at from payment_attempts where id=${a.id}
        and lease_generation=${a.lease_generation} and lease_until>clock_timestamp() for update`
      if(!owned)return null
      for(const {receipt,keys} of unconfirmedPayouts)await recordUnconfirmedPayout(tx,p.chain_id,receipt,keys)
      const unconfirmed=await tx`select o.tx_hash,o.block_number,o.block_hash,o.transfer_keys from settlement_unconfirmed_payouts o
        join transaction_candidates c on c.chain_id=o.chain_id and c.tx_hash=o.tx_hash where c.payment_attempt_id=${a.id}`
      let conflicting=finalizedCandidates>1, changedReceipt=false
      for(const receipt of inconclusiveReverts) {
        const {markedDisputed}=await recordReceipt(tx,p.chain_id,receipt.transactionHash,receipt)
        conflicting||=markedDisputed
      }
      for(const {candidate,receipt} of observations) {
        if(settled?.candidate.tx_hash!==candidate.tx_hash&&unconfirmed.some(log=>
          log.tx_hash===candidate.tx_hash&&sameHash(log.block_hash,receipt.blockHash)))continue
        const {fingerprint}=await recordReceipt(tx,p.chain_id,candidate.tx_hash,receipt)
        if(candidate.finalized_receipt_digest&&candidate.finalized_receipt_digest!==fingerprint)changedReceipt=true
        await tx`update transaction_candidates set finalized_receipt_digest=${fingerprint},
          finalized_receipt_block_number=${String(receipt.blockNumber)},finalized_receipt_block_hash=${receipt.blockHash}
          where payment_attempt_id=${a.id} and tx_hash=${candidate.tx_hash} and finalized_receipt_digest is null`
      }
      if(!conflicting&&finalizedCandidates===1) {
        const [other]=await tx`select 1 from transaction_candidates where payment_attempt_id=${a.id}
          and tx_hash<>${lastFinalized.candidate.tx_hash} and finalized_receipt_digest is not null limit 1`
        conflicting=Boolean(other)
      }
      conflicting=conflicting||changedReceipt
      if(conflicting&&!owned.receipt_conflict_at)await tx`update payment_attempts set receipt_conflict_at=now() where id=${a.id}`
      const [history]=await tx`select 1 from transaction_candidates where payment_attempt_id=${a.id}
        and finalized_receipt_digest is not null limit 1`
      const receiptHistory=await tx`select o.tx_hash,o.block_number,o.block_hash,o.disputed_at
        from settlement_receipt_observations o join transaction_candidates c
          on c.chain_id=o.chain_id and c.tx_hash=o.tx_hash
        where c.payment_attempt_id=${a.id}`
      return {conflicting,changedReceipt,receiptHistory,unconfirmed,previous:Boolean(owned.receipt_conflict_at),
        history:Boolean(history)||unconfirmed.length>0}
    })
    if(!observed)return
    const conflictingReceipts=observed.conflicting&&!observed.previous
    if(conflictingReceipts)trace('payment_conflicting_finalized_receipts',{payment_id:p.id,chain_id:profile.chainId})
    // Preserve recovery evidence but poll a single undisputed pending payout normally.
    const [pending]=unconfirmedPayouts
    if(!expired&&pending?.expected&&unconfirmedPayouts.length===1&&!finalizedCandidates&&
      !lookupFailed&&!ambiguousTransfer&&!orphanedCandidate&&!observed.previous&&!observed.conflicting&&
      !observed.receiptHistory.length&&observed.unconfirmed.length===1&&
      compatiblePayoutObservation(observed.unconfirmed[0],pending.receipt,pending.keys))return defer(a,'confirming')
    const settleHash=lastFinalized?.candidate.tx_hash
    const settleBlock=lastFinalized?.receipt.blockHash
    const incompatibleHistory=[
      ...observed.receiptHistory.filter(row=>row.disputed_at||row.tx_hash!==settleHash||row.block_hash!==settleBlock),
      ...observed.unconfirmed.filter(row=>!settled||!compatiblePayoutObservation(row,settled.receipt,settled.keys)),
    ]
    let conflictUnresolved=observed.previous||observed.conflicting||incompatibleHistory.length>0||orphanedCandidate
    async function finishReceipt() {
      if(conflictUnresolved||lookupFailed||receiptAwaitingFinality||ambiguousTransfer||finalizedCandidates!==1)return false
      if(settled) {
        await sql.begin(async tx=>{
          const [owned]=await tx`select * from payment_attempts where id=${a.id} and lease_generation=${a.lease_generation}
            and lease_until>clock_timestamp() for update`
          if(owned&&!terminal.includes(owned.status))await recordOutcome({tx,p,a,...settled})
        })
      } else if(mismatch||reverted) {
        await failPayment(a,p,{reopen:reverted})
      } else return false
      return true
    }
    if(await finishReceipt())return
    let expiredFinalized, finalizedNonceConsumed=false
    const reservedNonce=Number(a.relayer_nonce)
    if(expired) {
      const finalized=await rpc.getBlock({blockTag:'finalized'})
      if(finalized.timestamp>BigInt(permit.deadline)) {
        expiredFinalized=finalized
        await sql.begin(async tx=>{
          const [owned]=await tx`update payment_attempts set signature_box=null where id=${a.id}
            and lease_generation=${a.lease_generation} and lease_until>clock_timestamp() and signature_box is not null returning id`
          if(owned)await tx`update transaction_candidates set raw_box=null where payment_attempt_id=${a.id}`
        })
        const finalizedNonce=await rpc.getTransactionCount({address:a.relayer_address,blockNumber:finalized.number})
        const canonical=await rpc.getBlock({blockNumber:finalized.number})
        finalizedNonceConsumed=Boolean(canonical.number===finalized.number&&sameHash(canonical.hash,finalized.hash)&&finalizedNonce>reservedNonce)
        if(finalizedNonceConsumed)await sql`update payment_attempts
          set nonce_consumed_at=coalesce(nonce_consumed_at,clock_timestamp())
          where id=${a.id} and lease_generation=${a.lease_generation} and lease_until>clock_timestamp()`
      }
    }
    if(finalizedNonceConsumed&&!a.nonce_consumed_at)return defer(a,'reconciling',0)
    if((observed.previous||incompatibleHistory.length||orphanedCandidate)&&finalizedCandidates===1&&lastFinalized&&!lookupFailed&&!receiptAwaitingFinality) {
      try {
        const finalized=expiredFinalized??await rpc.getBlock({blockTag:'finalized'})
        const consumed=await findNonceTransaction(rpc,finalized,a.relayer_address,Number(a.relayer_nonce),
          a.relayer_nonce_block===null?undefined:BigInt(a.relayer_nonce_block),a,onProgress)
        let initialBlockReplaced=!observed.changedReceipt
        if(observed.changedReceipt) {
          const initial=lastFinalized.candidate
          if(initial.finalized_receipt_block_number!==null&&initial.finalized_receipt_block_hash&&
            BigInt(initial.finalized_receipt_block_number)<=finalized.number) {
            const canonical=await rpc.getBlock({blockNumber:BigInt(initial.finalized_receipt_block_number)})
            initialBlockReplaced=canonical.number===BigInt(initial.finalized_receipt_block_number)&&
              replacedHash(canonical.hash,initial.finalized_receipt_block_hash)
          }
        }
        const disputesResolved=await disputedBlocksReplaced(rpc,finalized,incompatibleHistory)
        conflictUnresolved=!initialBlockReplaced||!disputesResolved||
          consumed?.hash?.toLowerCase()!==lastFinalized.candidate.tx_hash||!sameHash(consumed?.blockHash,lastFinalized.receipt.blockHash)
      } catch {
        trace('payment_nonce_history_unavailable',{payment_id:p.id,chain_id:profile.chainId})
      }
    }
    if(await finishReceipt())return
    const unresolvedEvidence=observed.previous||observed.conflicting||observed.history||ambiguousTransfer
    if(expired) {
      if(!expiredFinalized)return defer(a,unresolvedEvidence?'reconciling':'submission_unknown')
      if(!finalizedNonceConsumed) {
        trace('expired_payment_nonce_pending',{payment_id:p.id,chain_id:profile.chainId,relayer_nonce:reservedNonce})
        return defer(a,unresolvedEvidence?'reconciling':'submission_unknown',60)
      }
      if(ambiguousTransfer||lookupFailed||receiptAwaitingFinality)return defer(a,'reconciling')
      if(conflictUnresolved&&(!orphanedCandidate||unresolvedEvidence)&&
        (finalizedCandidates!==0||!await disputedBlocksReplaced(rpc,expiredFinalized,[...observed.receiptHistory,...observed.unconfirmed]))) {
        return defer(a,'reconciling')
      }
      const consumed=await findNonceTransaction(rpc,expiredFinalized,a.relayer_address,reservedNonce,
        a.relayer_nonce_block===null?undefined:BigInt(a.relayer_nonce_block),a,onProgress)
      if(consumed&&!candidates.some(candidate=>candidate.tx_hash===consumed.hash.toLowerCase())&&
        sameHash((await rpc.getBlock({blockNumber:expiredFinalized.number})).hash,expiredFinalized.hash)) {
        if(consumed.to?.toLowerCase()!==a.relayer_address||consumed.value!==0n||consumed.input!=='0x')return defer(a,'reconciling')
        const receipt=await finalizedReceipt(rpc,consumed.hash)
        const parties={token:p.token_address,from:permit.payer,to:p.recipient}
        if(sameHash(receipt?.blockHash,consumed.blockHash)&&!(receipt.status==='reverted'&&receipt.logs.length)&&
          !positiveTokenTransfer(receipt,parties)) {
          trace('payment_nonce_reconciled',{payment_id:p.id,chain_id:profile.chainId,tx_hash:consumed.hash})
          return failPayment(a,p)
        }
      }
      return defer(a,'reconciling')
    }
    let replacementSafe=false
    const hasBroadcast=candidates.some(candidate=>candidate.broadcast_attempted_at)
    if((orphanedCandidate||observed.history||a.status==='reconciling')&&hasBroadcast&&a.relayer_nonce!==null&&!a.nonce_consumed_at&&
      finalizedCandidates===0&&!ambiguousTransfer&&!lookupFailed&&!receiptAwaitingFinality) {
      const [head,finalized]=await Promise.all([rpc.getBlock({blockTag:'latest'}),rpc.getBlock({blockTag:'finalized'})])
      const [nonce,finalNonce,canonical,checkpoint,historyReplaced]=await Promise.all([
        rpc.getTransactionCount({address:a.relayer_address,blockNumber:head.number}),
        rpc.getTransactionCount({address:a.relayer_address,blockNumber:finalized.number}),
        rpc.getBlock({blockNumber:head.number}),rpc.getBlock({blockNumber:finalized.number}),
        disputedBlocksReplaced(rpc,finalized,[...observed.receiptHistory,...observed.unconfirmed]),
      ])
      replacementSafe=historyReplaced&&head.number>=finalized.number&&nonce===reservedNonce&&finalNonce===reservedNonce&&
        canonical.number===head.number&&sameHash(canonical.hash,head.hash)&&
        checkpoint.number===finalized.number&&sameHash(checkpoint.hash,finalized.hash)
      if(replacementSafe)conflictUnresolved=false
    }
    if(conflictUnresolved||ambiguousTransfer||((observed.history||a.status==='reconciling')&&finalizedCandidates===0&&!replacementSafe)) {
      return defer(a,unresolvedEvidence?'reconciling':'submission_unknown')
    }
    if(lookupFailed)return defer(a)
    if(receiptAwaitingFinality)return defer(a,'confirming')
    if(profile.relayer!==a.relayer_address||profile.relayer!==permit.spender) {
      if(!candidates.some(candidate=>candidate.broadcast_attempted_at)) return failPayment(a,p,{releaseNonce:true})
      throw Error('attempt_relayer_profile_mismatch')
    }
    const data=await permitData(p,permit,box.open(a.signature_box))
    const calldataHash=calldataDigest(data)
    let candidate=candidates.find(row=>row.route==='direct')??candidates[0]
    const stale=candidate?.broadcast_attempted_at &&
      Date.now()-new Date(candidate.broadcast_attempted_at).getTime()>=30_000
    const sponsorUnavailable=candidate?.route==='sponsored'&&!profile.megaFuel
    const shouldReplace=sponsorUnavailable||(candidate?.route==='sponsored'&&candidate.broadcast_attempted_at&&
      (replacementSafe||!candidate.acknowledged_at||stale))
    let initial
    if(!candidate||shouldReplace) {
      try {
        initial=await rpc.estimateGas({account:profile.relayer,to:profile.permit2,data})
      } catch (error) {
        if(!candidate&&error.walk?.(cause=>['ExecutionRevertedError','ContractFunctionRevertedError'].includes(cause.name))) {
          return failPayment(a,p,{releaseNonce:true})
        }
        throw error
      }
    }
    if(a.relayer_nonce===null) {
      const checkpoint=await rpc.getBlock({blockTag:'finalized'})
      const nextNonce=await rpc.getTransactionCount({address:profile.relayer,blockTag:'latest'})
      a=await sql.begin(async tx=>{
        await tx`select pg_advisory_xact_lock(hashtextextended(${'relay:'+p.chain_id+':'+profile.relayer},0))`
        const [busy]=await tx`select id from payment_attempts where chain_id=${p.chain_id} and relayer_address=${profile.relayer}
          and relayer_nonce is not null and id<>${a.id}
          and ((status not in ('confirmed','failed') and nonce_consumed_at is null) or relayer_nonce>=${nextNonce})
          limit 1`
        if(busy) return null
        if(a.budget_deferred) {
          await tx`select pg_advisory_xact_lock(hashtextextended(${'settlement-admission:'+p.chain_id+':'+profile.relayer},0))`
          if(!await settlementHasCapacity(tx,p.chain_id,profile.relayer,p.integration_id,a.id))return null
        }
        const [next]=await tx`update payment_attempts set relayer_nonce=${nextNonce},relayer_nonce_block=${String(checkpoint.number)},
          calldata_hash=${calldataHash},budget_deferred=false where id=${a.id}
          and lease_generation=${a.lease_generation} and lease_until>clock_timestamp() returning *`
        return next
      }) ?? a
      if(a.relayer_nonce===null) return defer(a)
    }
    const nonce=Number(a.relayer_nonce)
    const latest=await rpc.getTransactionCount({address:profile.relayer,blockTag:'latest'})
    if(latest>nonce)return defer(a,'confirming')
    if(latest<nonce) {
      if(!candidates.some(candidate=>candidate.broadcast_attempted_at)) {
        const finalized=await rpc.getBlock({blockTag:'finalized'})
        if(a.relayer_nonce_block!==null&&finalized.number>=BigInt(a.relayer_nonce_block)&&
          await rpc.getTransactionCount({address:profile.relayer,blockNumber:finalized.number})<nonce) {
          trace('payment_nonce_reservation_invalidated',{payment_id:p.id,chain_id:profile.chainId,relayer_nonce:nonce})
          return failPayment(a,p,{releaseNonce:true})
        }
      }
      return defer(a,'confirming')
    }
    if(a.calldata_hash!==calldataHash) throw Error('calldata_mismatch')
    const maySponsor=async()=>{
      if(!profile.megaFuel) return false
      const request={from:profile.relayer,to:profile.permit2,data,value:'0x0',gas:'0x'+(initial*12n/10n).toString(16),gasPrice:'0x0'}
      const result=await provider(profile.megaFuel,'pm_isSponsorable',[request]).catch(()=>null)
      return result?.sponsorable===true
    }
    if(!candidate||shouldReplace) {
      if(replacementSafe&&a.status==='reconciling') {
        const [signable]=await sql`update payment_attempts set status='submission_unknown'
          where id=${a.id} and lease_generation=${a.lease_generation} and lease_until>clock_timestamp()
            and status='reconciling' and relayer_nonce=${a.relayer_nonce} and nonce_consumed_at is null returning *`
        if(!signable)return
        a=signable
      }
      const route=shouldReplace?'direct':await maySponsor()?'sponsored':'direct'
      // An invocation timeout can occur after the signer persisted its budget reservation.
      let raw
      try {
        raw=await sign(context,profile,{attemptId:a.id,generation:a.lease_generation,mode:route})
      } catch(error) {
        trace('payment_signature_rejected',{payment_id:p.id,attempt_id:a.id,chain_id:profile.chainId,route,
          reason:retryableSigningErrors.has(error.message)?error.message:'signer_unavailable'})
        if(!candidate&&retryableSigningErrors.has(error.message)) {
          const [gasReservation]=await sql`select 1 from direct_gas_reservations where attempt_id=${a.id} limit 1`
          if(gasReservation)return failPayment(a,p,{releaseNonce:true})
          const [released]=await sql`update payment_attempts set relayer_nonce=null,relayer_nonce_block=null,calldata_hash=null,
            lease_until=null,next_check=now()+interval '1 minute',budget_deferred=${error.message==='direct_gas_budget_exceeded'}
            where id=(${liveSigningLease(sql,a)})
              and status in ('reserved','confirming')
              and not exists(select 1 from transaction_candidates where payment_attempt_id=${a.id}) returning id`
          if(released)trace('payment_signing_deferred',{payment_id:p.id,chain_id:profile.chainId,reason:error.message})
          return
        }
        if(!shouldReplace||!retryableSigningErrors.has(error.message))throw error
        if(sponsorUnavailable)return defer(a,candidate.broadcast_attempted_at?'submission_unknown':'signed',30)
        if(Date.now()-new Date(candidate.broadcast_attempted_at).getTime()<30_000) {
          return defer(a,'submission_unknown',30)
        }
        trace('sponsored_payment_retry',{payment_id:p.id,chain_id:profile.chainId,reason:error.message})
      }
      if(raw) {
        const parsed=parseTransaction(raw)
        if(parsed.chainId!==profile.chainId||parsed.nonce!==Number(a.relayer_nonce)||parsed.to?.toLowerCase()!==profile.permit2||
          parsed.data!==data||(parsed.value??0n)!==0n||!parsed.gas||parsed.gas>BigInt(profile.maxGas)||
          parsed.type!=='legacy'||
          (route==='sponsored'?(parsed.gasPrice??0n)!==0n:!parsed.gasPrice||parsed.gasPrice>BigInt(profile.maxGasPrice))||
          (await recoverTransactionAddress({serializedTransaction:raw})).toLowerCase()!==profile.relayer) throw Error('signer_return_mismatch')
        candidate=await sql.begin(async tx=>{
          const [owned]=await liveSigningLease(tx,a)
          if(!owned)return null
          const [saved]=await tx`insert into transaction_candidates(chain_id,tx_hash,payment_attempt_id,route,raw_box)
            values(${p.chain_id},${keccak256(raw)},${a.id},${route},${box.seal(raw)}) returning *`
          await tx`update payment_attempts set status='signed' where id=${a.id}`
          return saved
        })
        if(candidate)trace('payment_signature_recorded',{payment_id:p.id,attempt_id:a.id,
          chain_id:profile.chainId,route,tx_hash:candidate.tx_hash})
      }
    }
    if(!candidate) return defer(a)
    if(candidate.acknowledged_at&&Date.now()-new Date(candidate.broadcast_attempted_at).getTime()<30_000) return defer(a,'submitted')
    if(initial===undefined) {
      try {
        initial=await rpc.estimateGas({account:profile.relayer,to:profile.permit2,data})
      } catch(error) {
        if(!error.walk?.(cause=>['ExecutionRevertedError','ContractFunctionRevertedError'].includes(cause.name)))throw error
        if(candidates.some(row=>row.broadcast_attempted_at))return defer(a,'confirming')
        return failPayment(a,p,{releaseNonce:true})
      }
    }
    if(Number(permit.deadline)<=Date.now()/1000) return defer(a,'submission_unknown')
    const raw=box.open(candidate.raw_box)
    if(keccak256(raw)!==candidate.tx_hash)throw Error('candidate_raw_hash_mismatch')
    // Signed bytes cannot be resized. Keep the nonce reserved and recheck before retrying.
    if(initial>parseTransaction(raw).gas)return defer(a,candidates.some(row=>row.broadcast_attempted_at)?'confirming':'signed')
    const recorded=await sql.begin(async tx=>{
      const [owned]=await liveSigningLease(tx,a)
      if(!owned||Number(permit.deadline)<=Date.now()/1000)return false
      const [marked]=await tx`update transaction_candidates set broadcast_attempted_at=now()
        where chain_id=${p.chain_id} and tx_hash=${candidate.tx_hash} and payment_attempt_id=${a.id} returning tx_hash`
      return Boolean(marked)
    })
    if(!recorded)return
    try {
      const answer=candidate.route==='sponsored'?await provider(profile.megaFuel,'eth_sendRawTransaction',[raw]):
        await rpc.sendRawTransaction({serializedTransaction:raw})
      if(answer?.toLowerCase()!==candidate.tx_hash) throw Error('provider_ack_mismatch')
      await sql.begin(async tx=>{
        const [owned]=await liveSigningLease(tx,a)
        if(owned)await tx`update transaction_candidates set acknowledged_at=now()
          where chain_id=${p.chain_id} and tx_hash=${candidate.tx_hash} and payment_attempt_id=${a.id}`
      })
      await defer(a,'submitted')
    } catch {
      trace('broadcast_ack_unknown',{payment_id:p.id,chain_id:profile.chainId,route:candidate.route})
      await defer(a,'submission_unknown')
    }
  }
  async function unassignedRefundTransfers(sql,refund,transfers) {
    if(!transfers.length)return []
    const assigned=await sql`select tx_hash,log_index,block_hash,transfer_amount from transfer_evidence where chain_id=${refund.chain_id}
      and refund_id is distinct from ${refund.id} and tx_hash=any(${transfers.map(transfer=>transfer.transactionHash)}::text[])`
    return transfersOutsideEvidence(transfers,assigned)
  }
  async function unresolvedRefundTransfers(refund,transfers) {
    if(!transfers.length)return []
    const resolved=await sql`select tx_hash,log_index,block_hash,transfer_amount from refund_transfer_conflicts where refund_id=${refund.id}
      and chain_id=${refund.chain_id} and resolved_at is not null
      and tx_hash=any(${transfers.map(log=>log.transactionHash)}::text[])`
    return transfersOutsideEvidence(transfers,resolved)
  }
  async function recordRefundConflicts(tx,refund,transfers) {
    const fresh=await unassignedRefundTransfers(tx,refund,transfers)
    if(fresh.length)await tx`insert into refund_transfer_conflicts (refund_id,chain_id,tx_hash,log_index,block_hash,block_number,transfer_amount)
      select ${refund.id}::uuid,${refund.chain_id}::bigint,tx_hash,log_index,block_hash,block_number,transfer_amount from unnest(
        ${fresh.map(log=>log.transactionHash)}::text[],${fresh.map(log=>log.logIndex)}::integer[],
        ${fresh.map(log=>log.blockHash)}::text[],${fresh.map(log=>String(log.blockNumber))}::bigint[],
        ${fresh.map(log=>String(log.args.value))}::numeric[]
      ) as logs(tx_hash,log_index,block_hash,block_number,transfer_amount)
      on conflict (refund_id,tx_hash,log_index) do update set block_hash=excluded.block_hash,
        block_number=excluded.block_number,transfer_amount=excluded.transfer_amount,resolved_at=null
      where (refund_transfer_conflicts.block_hash,refund_transfer_conflicts.transfer_amount)
        is distinct from (excluded.block_hash,excluded.transfer_amount)`
    const [conflict]=await tx`select tx_hash,log_index,block_hash,block_number from refund_transfer_conflicts where refund_id=${refund.id}
      and resolved_at is null order by tx_hash,log_index limit 1`
    if(!conflict)return
    await tx`update refunds set status='recovery_required',scan_generation=scan_generation+1,
      observed_transfer_hash=coalesce(observed_transfer_hash,${conflict.tx_hash}),
      observed_transfer_log_index=coalesce(observed_transfer_log_index,${conflict.log_index}),
      observed_transfer_block_hash=case when observed_transfer_hash is null then ${conflict.block_hash} else observed_transfer_block_hash end,
      observed_transfer_block_number=case when observed_transfer_hash is null then ${conflict.block_number}::bigint else observed_transfer_block_number end,
      observed_transfer_conflict=true,observed_transfer_conflict_hash=${conflict.tx_hash},
      observed_transfer_conflict_log_index=${conflict.log_index} where id=${refund.id}`
  }
  async function persistRefundConflicts(refund,payment,conflicts,candidate) {
    await sql.begin(async tx=>{
      await tx`select id from payments where id=${payment.id} for update`
      const [current]=await tx`select * from refunds where id=${refund.id} and scan_generation=${refund.scan_generation}
        and status in ('submitted','confirming','recovery_required') for update`
      if(!current)return
      const [owned]=await tx`select 1 from refund_transaction_submissions where refund_id=${refund.id}
        and tx_hash=${candidate.tx_hash} and claim_generation=${candidate.claim_generation}
        and rejected_at is null and completed_at is null for update`
      if(owned)await recordRefundConflicts(tx,current,conflicts)
    })
  }
  async function registeredRefundReplacement(rpc,refund,payment,finalized,orphanHash,onProgress) {
    const candidates=await sql`select tx_hash from refund_transaction_submissions where refund_id=${refund.id}
      and tx_hash<>${orphanHash} and wallet_associated and rejected_at is null and completed_at is null`
    for(const {tx_hash:hash} of candidates) {
      const receipt=await finalizedReceipt(rpc,hash)
      onProgress?.()
      if(!receipt||receipt.blockNumber>finalized.number||receipt.blockNumber<=BigInt(refund.prepared_block))continue
      const transaction=await rpc.getTransaction({hash})
      if(transaction.hash.toLowerCase()===hash&&transaction.blockHash?.toLowerCase()===receipt.blockHash&&
        transaction.from.toLowerCase()===payment.recipient&&transaction.nonce===Number(refund.expected_nonce))return transaction
    }
    return null
  }
  function validTransferLogs(logs,{token,from,to},start,end) {
    return logs.every(log=>!log.removed&&typeof log.blockNumber==='bigint'&&log.blockNumber>=start&&log.blockNumber<=end&&
      /^0x[0-9a-f]{64}$/i.test(log.transactionHash??'')&&/^0x[0-9a-f]{64}$/i.test(log.blockHash??'')&&
      Number.isInteger(log.logIndex)&&log.logIndex>=0&&typeof log.args?.value==='bigint'&&log.args.value>=0n&&
      log.address?.toLowerCase()===token&&log.args.from?.toLowerCase()===from&&log.args.to?.toLowerCase()===to)
  }
  async function canonicalConflictLogs(rpc,logs,onProgress) {
    const heights=new Map()
    for(const log of logs) {
      const entries=heights.get(log.blockNumber)??[]
      entries.push(log)
      heights.set(log.blockNumber,entries)
    }
    const groups=[...heights.entries()]
    for(let start=0;start<groups.length;start+=16) {
      const checks=await Promise.all(groups.slice(start,start+16).map(async ([height,entries])=>{
        const block=await rpc.getBlock({blockNumber:height})
        return entries.every(log=>includesReceipt(block,log))
      }))
      if(checks.some(valid=>!valid))return false
      onProgress?.()
    }
    return true
  }
  async function readRefundLogPage(rpc,parties,start,finalized) {
    const requestedEnd=start+2499n<finalized.number?start+2499n:finalized.number
    const getAnchor=end=>end===finalized.number?finalized:rpc.getBlock({blockNumber:end})
    async function read(from,to) {
      const logs=await rpc.getLogs({address:parties.token,event:getAbiItem({abi:tokenAbi,name:'Transfer'}),
        args:{from:parties.from,to:parties.to},fromBlock:from,toBlock:to})
      if(!validTransferLogs(logs,parties,from,to))throw Error('invalid_refund_log_evidence')
      return logs.map(log=>({...log,transactionHash:log.transactionHash.toLowerCase(),blockHash:log.blockHash.toLowerCase()}))
    }
    let end=requestedEnd
    while(true) {
      const before=await getAnchor(end)
      if(before.number!==end||!isHash(before.hash))return null
      if(start>end)return {end,before,logs:[]}
      try {
        const logs=await read(start,end)
        const width=end-start+1n
        const ranges=[]
        let batchEnd=end
        for(let i=0;i<31&&batchEnd<requestedEnd;i++) {
          const from=batchEnd+1n
          batchEnd=batchEnd+width<requestedEnd?batchEnd+width:requestedEnd
          ranges.push([from,batchEnd])
        }
        if(!ranges.length)return {end,before,logs}
        const batchAnchor=await getAnchor(batchEnd)
        if(batchAnchor.number!==batchEnd||!isHash(batchAnchor.hash))return null
        const batch=await Promise.allSettled(ranges.map(([from,to])=>read(from,to)))
        if(batch.some(page=>page.status==='rejected'))return {end,before,logs}
        const firstAnchor=await rpc.getBlock({blockNumber:end})
        if(firstAnchor.number!==end||!sameHash(firstAnchor.hash,before.hash))return null
        return {end:batchEnd,before:batchAnchor,logs:logs.concat(...batch.map(page=>page.value))}
      } catch(error) {
        if(error.message==='invalid_refund_log_evidence')return null
        const isRangeLimit=reason=>reason.code===-32005||
          /block range|range is too (?:large|wide)|too many (?:results|logs)|query returned more than/i.test(reason.message??'')
        if(end===start||!(isRangeLimit(error)||error.walk?.(reason=>isRangeLimit(reason))))throw error
        end=start+(end-start)/2n
      }
    }
  }
  async function coversRefundScanTarget(rpc,finalized,refund,candidate) {
    if(candidate.scan_target_block==null||!candidate.scan_target_hash)return true
    const height=BigInt(candidate.scan_target_block)
    if(finalized.number<height)return false
    const prior=height===finalized.number?finalized:await rpc.getBlock({blockNumber:height})
    if(prior.number!==height)return false
    if(sameHash(prior.hash,candidate.scan_target_hash))return true
    if(!replacedHash(prior.hash,candidate.scan_target_hash))return false
    const [target,head]=await Promise.all([rpc.getBlock({blockNumber:height}),rpc.getBlock({blockNumber:finalized.number})])
    if(target.number!==height||!sameHash(target.hash,prior.hash)||head.number!==finalized.number||
      !sameHash(head.hash,finalized.hash))return false
    await sql.begin(async tx=>{
      const [owned]=await tx`select id from refunds where id=${refund.id} and scan_generation=${refund.scan_generation}
        and status in ('awaiting_signature','submitted','confirming','recovery_required') for update`
      if(!owned)return
      const [reset]=await tx`update refund_transaction_submissions set scanned_through_block=null,scanned_through_hash=null,
        replacement_scan_block=null,replacement_scan_hash=null,replacement_payout_seen=false,
        scan_target_block=${String(finalized.number)},scan_target_hash=${finalized.hash.toLowerCase()},
        checked_at=null,scan_continue_at=null
        where refund_id=${refund.id} and tx_hash=${candidate.tx_hash} and claim_generation=${candidate.claim_generation}
          and rejected_at is null and completed_at is null and scan_target_block=${candidate.scan_target_block}::bigint and scan_target_hash=${candidate.scan_target_hash}
        returning refund_id`
      if(reset)await tx`update refunds set scan_generation=scan_generation+1 where id=${refund.id}`
    })
    return false
  }
  async function readRefundLogBatch(rpc,parties,start,target,onProgress) {
    const page=await readRefundLogPage(rpc,parties,start,target)
    if(!page||page.end>=target.number||page.end-start>=2499n)return page
    const anchors=[page]
    const deadline=Date.now()+12_000
    let last=page
    while(anchors.length<8&&last.end<target.number&&Date.now()<deadline) {
      onProgress?.()
      const next=await readRefundLogPage(rpc,parties,last.end+1n,target)
      if(!next)return null
      anchors.push(next)
      last=next
    }
    const anchored=await Promise.all(anchors.map(async block=>{
      const confirmed=await rpc.getBlock({blockNumber:block.end})
      return confirmed.number===block.end&&sameHash(confirmed.hash,block.before.hash)
    }))
    if(!anchored.every(Boolean))return null
    return {...last,logs:anchors.flatMap(block=>block.logs)}
  }
  async function verifyRefundPayouts(rpc,refund,payment,finalized,consumed,checkpoint,knownReceipt,onProgress) {
    const hash=consumed.hash.toLowerCase()
    const [{wallet_associated:associated}={}]=await sql`select wallet_associated from refund_transaction_submissions
      where refund_id=${refund.id} and tx_hash=${hash} and rejected_at is null`
    if(consumed.from.toLowerCase()!==payment.recipient||consumed.nonce!==Number(refund.expected_nonce))return false
    const receipt=knownReceipt??await finalizedReceipt(rpc,hash)
    if(!receipt||receipt.blockHash!==consumed.blockHash?.toLowerCase()||receipt.blockNumber>finalized.number||
      receipt.blockNumber<=BigInt(refund.prepared_block)||(receipt.status==='reverted'&&receipt.logs.length))return false
    const parties={token:payment.token_address,from:payment.recipient,to:payment.payer,amount:refund.amount}
    const exactCall=consumed.to?.toLowerCase()===payment.token_address&&consumed.value===0n&&
      consumed.input===refundData(payment.payer,refund.amount)
    const payout=exactCall?matchingTransfer(receipt,parties):null
    const unexpected=payout?[]:await unresolvedRefundTransfers(refund,positiveTokenTransfers(receipt,parties))
    if(unexpected.length) {
      await persistRefundConflicts(refund,payment,unexpected,checkpoint)
      return false
    }
    if(!associated) {
      if(hash!==checkpoint.tx_hash&&!refund.observed_transfer_conflict&&
        (refund.observed_transfer_hash===checkpoint.tx_hash||checkpoint.finalized_revert_at)) {
        await sql`update refund_transaction_submissions s set replacement_hash=${hash},replacement_block_hash=${receipt.blockHash},
          replacement_scan_block=null,replacement_scan_hash=null,replacement_payout_seen=false
          from refunds r where s.refund_id=r.id and r.id=${refund.id} and r.scan_generation=${refund.scan_generation}
            and s.tx_hash=${checkpoint.tx_hash} and s.claim_generation=${checkpoint.claim_generation}
            and s.submitted_at=${checkpoint.submitted_at_exact}::timestamptz
            and s.rejected_at is null and s.completed_at is null
            and (s.replacement_hash is distinct from ${hash} or s.replacement_block_hash is distinct from ${receipt.blockHash})`
      }
    }

    if(!await coversRefundScanTarget(rpc,finalized,refund,checkpoint))return false
    // Include transactions already mined at observation without chasing later wallet activity.
    let target=finalized
    if(payout) {
      const pinned=checkpoint.replacement_hash===hash&&sameHash(checkpoint.replacement_block_hash,receipt.blockHash)&&
        checkpoint.replacement_scan_block!=null&&checkpoint.scan_target_block!=null&&isHash(checkpoint.scan_target_hash)
      target=pinned?{number:BigInt(checkpoint.scan_target_block),hash:checkpoint.scan_target_hash}:
        await rpc.getBlock({blockTag:'latest'})
      if(typeof target.number!=='bigint'||!isHash(target.hash)||target.number<receipt.blockNumber||
        (!pinned&&target.number<finalized.number))return false
      if(pinned)finalized=target
      else if(target.number>finalized.number) {
        const [mined,settled]=await Promise.all([target,finalized].map(block=>
          rpc.getTransactionCount({address:payment.recipient,blockNumber:block.number})))
        if(mined<settled||!sameHash((await rpc.getBlock({blockNumber:target.number})).hash,target.hash))return false
        if(mined===settled)target=finalized
      }
    }
    const first=BigInt(refund.prepared_block)+1n
    let start=first, payoutSeen=false, savedBoundary
    if(checkpoint.replacement_hash===hash&&sameHash(checkpoint.replacement_block_hash,receipt.blockHash)&&checkpoint.replacement_scan_block!==null) {
      const saved=BigInt(checkpoint.replacement_scan_block)
      if(saved>finalized.number)return false
      if((!payout||saved<receipt.blockNumber||checkpoint.replacement_payout_seen)&&
        sameHash((await rpc.getBlock({blockNumber:saved})).hash,checkpoint.replacement_scan_hash)) {
        start=saved+1n
        savedBoundary=saved
        payoutSeen=checkpoint.replacement_payout_seen
      }
    }
    const page=await readRefundLogBatch(rpc,parties,start,finalized,onProgress)
    if(!page)return false
    const {end,before,logs}=page
    let conflicts=[]
    if(start<=end) {
      const isExpected=log=>payout&&log.transactionHash===hash&&log.logIndex===payout.logIndex&&log.blockHash===receipt.blockHash
      if(logs.some(log=>isExpected(log)&&(log.args.value!==payout.args.value||log.blockNumber!==receipt.blockNumber)))return false
      const unassigned=await unassignedRefundTransfers(sql,refund,logs.filter(log=>log.args.value>0n))
      conflicts=await unresolvedRefundTransfers(refund,unassigned.filter(log=>!isExpected(log)))
      const expected=unassigned.filter(isExpected)
      if(expected.length>1||(expected.length===1&&payoutSeen))return false
      payoutSeen=payoutSeen||expected.length===1
    }
    const [observedNonce,finalizedNonce,canonical,after,receiptBlock]=await Promise.all([
      payout?null:rpc.getTransactionCount({address:payment.recipient,blockTag:'pending'}),
      rpc.getTransactionCount({address:payment.recipient,blockNumber:finalized.number}),
      rpc.getBlock({blockNumber:finalized.number}),rpc.getBlock({blockNumber:end}),
      rpc.getBlock({blockNumber:receipt.blockNumber}),
    ])
    if(canonical.number!==finalized.number||!sameHash(canonical.hash,finalized.hash)||
      after.number!==end||!sameHash(after.hash,before.hash)||!includesReceipt(receiptBlock,receipt)||
      (savedBoundary!==undefined&&!sameHash((await rpc.getBlock({blockNumber:savedBoundary})).hash,checkpoint.replacement_scan_hash)))return false
    if(conflicts.length) {
      if(!await canonicalConflictLogs(rpc,conflicts,onProgress))return false
      await persistRefundConflicts(refund,payment,conflicts,checkpoint)
      return false
    }
    if(payout&&receipt.blockNumber<=end&&!payoutSeen)return false
    const finish=end===finalized.number&&finalizedNonce>Number(refund.expected_nonce)&&
      (payout?payoutSeen&&sameHash(target.hash,finalized.hash)&&target.number===finalized.number:observedNonce===finalizedNonce&&!payoutSeen)
    if(associated&&finish)return true
    await sql`update refund_transaction_submissions s set replacement_hash=${hash},replacement_block_hash=${receipt.blockHash},
      replacement_scan_block=${String(end)},replacement_scan_hash=${after.hash.toLowerCase()},replacement_payout_seen=${payoutSeen},
      scan_target_block=${String(target.number)},scan_target_hash=${target.hash.toLowerCase()},
      scan_continue_at=case when ${end<finalized.number&&!finish} then clock_timestamp() else null end
      from refunds r where s.refund_id=r.id and r.id=${refund.id} and r.scan_generation=${refund.scan_generation}
        and s.tx_hash=${checkpoint.tx_hash} and s.claim_generation=${checkpoint.claim_generation}
            and s.submitted_at=${checkpoint.submitted_at_exact}::timestamptz
        and s.rejected_at is null and s.completed_at is null`
    return false
  }
  async function retireEarlierRefundCandidate(rpc,refund,candidate) {
    if(refund.prepared_block===null||refund.observed_transfer_hash===candidate.tx_hash)return false
    const [evidence]=await sql`select tx_hash,block_number,block_hash from transfer_evidence
      where chain_id=${refund.chain_id} and tx_hash=${candidate.tx_hash} and refund_id is distinct from ${refund.id}
        and block_number<=${refund.prepared_block}::bigint limit 1`
    if(!evidence)return false
    const height=BigInt(evidence.block_number)
    const finalized=await rpc.getBlock({blockTag:'finalized'})
    if(finalized.number<BigInt(refund.prepared_block))return false
    const [block,checkpoint]=await Promise.all([rpc.getBlock({blockNumber:height}),rpc.getBlock({blockNumber:finalized.number})])
    if(!includesReceipt(block,{transactionHash:evidence.tx_hash,blockNumber:height,blockHash:evidence.block_hash})||
      checkpoint.number!==finalized.number||!sameHash(checkpoint.hash,finalized.hash))return false
    return sql.begin(async tx=>{
      const [owned]=await tx`select id from refunds where id=${refund.id} and scan_generation=${refund.scan_generation}
        and observed_transfer_hash is distinct from ${candidate.tx_hash}
        and status in ('submitted','confirming','recovery_required') for update`
      if(!owned)return false
      const [retired]=await tx`update refund_transaction_submissions set rejected_at=now()
        where refund_id=${refund.id} and tx_hash=${candidate.tx_hash} and rejected_at is null and completed_at is null
          and claim_generation=${candidate.claim_generation} and submitted_at=${candidate.submitted_at_exact}::timestamptz
          and not exists(select 1 from settlement_receipt_observations where chain_id=${refund.chain_id}
            and tx_hash=${candidate.tx_hash} and block_number>${refund.prepared_block}::bigint)
          and not exists(select 1 from settlement_unconfirmed_payouts where chain_id=${refund.chain_id}
            and tx_hash=${candidate.tx_hash} and block_number>${refund.prepared_block}::bigint)
        returning refund_id`
      return Boolean(retired)
    })
  }
  async function processRefund(candidate,onProgress) {
    const [r]=await sql`select r.*,s.scanned_through_block as scan_cursor,s.scanned_through_hash as scan_checkpoint
      from refunds r join refund_transaction_submissions s on s.refund_id=r.id
      where r.id=${candidate.refund_id} and s.tx_hash=${candidate.tx_hash} and s.claim_generation=${candidate.claim_generation}
        and s.rejected_at is null and s.completed_at is null`
    if(!r)return
    const [p]=await sql`select * from payments where id=${r.payment_id}`
    const profile=findChain(config,p.chain_id,p.profile_version)
    if(!profile) throw Error('chain_config_unavailable')
    const rpc=getRpc(profile)
    if(await rpc.getChainId()!==profile.chainId) throw Error('chain_mismatch')
    const checked=await inspectReceipt(rpc,candidate.tx_hash)
    const receipt=checked.receipt
    if(!receipt) {
      if(checked.status==='missing'&&await retireEarlierRefundCandidate(rpc,r,candidate))return
      if(checked.pendingReceipt&&candidate.wallet_associated&&r.expected_nonce!==null&&r.prepared_block!==null) {
        const pending=checked.pendingReceipt
        const transfers=positiveTokenTransfers(pending,{token:p.token_address,from:p.recipient,to:p.payer})
        if(transfers.length&&pending.blockNumber>BigInt(r.prepared_block)) {
          const withCurrentClaim=run=>sql.begin(async tx=>{
            await tx`select id from payments where id=${p.id} for update`
            const [current]=await tx`select id from refunds where id=${r.id}
              and scan_generation=${r.scan_generation} and status in ('submitted','confirming','recovery_required') for update`
            if(!current)return
            const [associated]=await tx`select 1 from refund_transaction_submissions
              where refund_id=${r.id} and tx_hash=${candidate.tx_hash} and claim_generation=${candidate.claim_generation}
                and wallet_associated
                and rejected_at is null and completed_at is null for update`
            if(!associated)return
            await run(tx)
            return true
          })
          // Persist the observation before either supplementary RPC can fail.
          const recorded=await withCurrentClaim(tx=>recordUnconfirmedPayout(tx,r.chain_id,pending,transfers.map(payoutTransferKey)))
          if(!recorded)return
          const [included,transaction]=await Promise.all([
            rpc.getBlock({blockNumber:pending.blockNumber}),rpc.getTransaction({hash:candidate.tx_hash}),
          ])
          if(included.hash?.toLowerCase()===pending.blockHash&&transaction.hash.toLowerCase()===candidate.tx_hash&&
            transaction.blockHash?.toLowerCase()===pending.blockHash) {
            const exact=transaction.from.toLowerCase()===p.recipient&&transaction.nonce===Number(r.expected_nonce)&&
              transaction.to?.toLowerCase()===p.token_address&&transaction.value===0n&&transaction.input===refundData(p.payer,r.amount)&&
              Boolean(matchingTransfer(pending,{token:p.token_address,from:p.recipient,to:p.payer,amount:r.amount}))
            if(!exact)return
            await withCurrentClaim(async tx=>{
              await tx`update refund_transaction_submissions set verified_sender=${p.recipient},verified_nonce=${transaction.nonce}
                where refund_id=${r.id} and tx_hash=${candidate.tx_hash}`
              await tx`update refunds set status='confirming' where id=${r.id} and status='submitted'`
            })
          }
        }
        return
      }
      const orphaned=checked.status==='orphaned'
      if(orphaned&&!candidate.orphan_observed) {
        const [saved]=await sql`update refund_transaction_submissions set orphan_observed=true
          where refund_id=${candidate.refund_id} and tx_hash=${candidate.tx_hash}
            and claim_generation=${candidate.claim_generation} and submitted_at=${candidate.submitted_at_exact}::timestamptz
            and rejected_at is null and completed_at is null returning tx_hash`
        if(!saved)return
      }
      const replacementRequired=orphaned||candidate.orphan_observed||Boolean(candidate.replacement_hash)
      const missingFinalized=checked.status==='missing'&&Boolean(candidate.finalized_revert_at)
      const overdue=checked.status==='missing'&&(missingFinalized||
        Date.now()-new Date(candidate.submitted_at).getTime()>=30*60_000)
      if(!overdue&&!replacementRequired)return
      const stale=await rpc.getTransaction({hash:candidate.tx_hash}).catch(async error=>{
        if(error.name!=='TransactionNotFoundError')throw error
        if(!orphaned)return null
        const block=await rpc.getBlock({blockHash:checked.orphanBlockHash,includeTransactions:true}).catch(blockError=>{
          if(blockError.name==='BlockNotFoundError')return null
          throw blockError
        })
        if(!sameHash(block?.hash,checked.orphanBlockHash))return null
        return block.transactions.find(tx=>typeof tx!=='string'&&tx.hash.toLowerCase()===candidate.tx_hash)??null
      })
      const staleAtReservedNonce=stale?.hash?.toLowerCase()===candidate.tx_hash&&stale.from.toLowerCase()===p.recipient&&
        stale.nonce===Number(r.expected_nonce)
      const observed=r.observed_transfer_hash===candidate.tx_hash
      const otherSender=stale?.hash?.toLowerCase()===candidate.tx_hash&&stale.from.toLowerCase()!==p.recipient
      if(otherSender&&(!replacementRequired||!stale.blockHash||stale.blockNumber===null))return
      const actualDifferentNonce=stale?.hash?.toLowerCase()===candidate.tx_hash&&stale.from.toLowerCase()===p.recipient&&
        stale.nonce!==Number(r.expected_nonce)
      const receiptHistory=await sql`select block_number,block_hash from settlement_receipt_observations
        where chain_id=${r.chain_id} and tx_hash=${candidate.tx_hash} and block_number>${r.prepared_block}::bigint
        union select block_number,block_hash from settlement_unconfirmed_payouts
        where chain_id=${r.chain_id} and tx_hash=${candidate.tx_hash} and block_number>${r.prepared_block}::bigint`
      if(observed&&r.observed_transfer_block_hash)receiptHistory.push({
        block_number:r.observed_transfer_block_number,block_hash:r.observed_transfer_block_hash,
      })
      if(observed&&!receiptHistory.length)return
      let superseded=false
      const verifiedNonce=candidate.verified_sender===p.recipient&&candidate.verified_nonce!==null&&
        Number(candidate.verified_nonce)===Number(r.expected_nonce)
      if(r.expected_nonce===null||r.prepared_block===null)return
      const nonce=Number(r.expected_nonce)
      const knownNonce=Boolean(candidate.finalized_revert_at)||observed&&!r.observed_transfer_conflict||
        staleAtReservedNonce||verifiedNonce||receiptHistory.length>0
      if(otherSender) {
        const finalized=await rpc.getBlock({blockTag:'finalized'})
        const originalBlock=await rpc.getBlock({blockNumber:stale.blockNumber})
        if(!finalized.hash||finalized.number<stale.blockNumber||originalBlock.number!==stale.blockNumber||
          !replacedHash(originalBlock.hash,stale.blockHash)||!await disputedBlocksReplaced(rpc,finalized,receiptHistory))return
        const sender=stale.from.toLowerCase()
        const prepared=BigInt(r.prepared_block)
        if(await rpc.getTransactionCount({address:sender,blockNumber:finalized.number})<=stale.nonce)return
        if(await rpc.getTransactionCount({address:sender,blockNumber:prepared})<=stale.nonce) {
          const canonical=await findNonceTransaction(rpc,finalized,sender,stale.nonce,prepared,undefined,onProgress)
          if(!canonical||canonical.hash.toLowerCase()===candidate.tx_hash)return
          const confirmed=await finalizedReceipt(rpc,canonical.hash)
          if(!confirmed||!sameHash(confirmed.blockHash,canonical.blockHash)||confirmed.blockNumber>finalized.number||
            (confirmed.status==='reverted'&&confirmed.logs.length))return
          const conflicts=positiveTokenTransfers(confirmed,{token:p.token_address,from:p.recipient,to:p.payer})
          if(conflicts.length) {
            await persistRefundConflicts(r,p,conflicts,candidate)
            return
          }
        }
        if(!sameHash((await rpc.getBlock({blockNumber:finalized.number})).hash,finalized.hash))return
        superseded=true
      } else if(knownNonce||actualDifferentNonce||replacementRequired) {
        const finalized=await rpc.getBlock({blockTag:'finalized'})
        const finalizedNonce=await rpc.getTransactionCount({address:p.recipient,blockNumber:finalized.number})
        if(finalizedNonce<=nonce||!await disputedBlocksReplaced(rpc,finalized,receiptHistory))return
        if(actualDifferentNonce){
          if(finalizedNonce<=stale.nonce)return
          const prepared=BigInt(r.prepared_block)
          const nonceAtPreparation=await rpc.getTransactionCount({address:p.recipient,blockNumber:prepared})
          if(nonceAtPreparation<=stale.nonce) {
            const replacementAtActualNonce=await findNonceTransaction(rpc,finalized,p.recipient,stale.nonce,prepared,undefined,onProgress)
            if(!replacementAtActualNonce||replacementAtActualNonce.hash.toLowerCase()===candidate.tx_hash)return
          }
        } else if(!knownNonce&&stale)return
        const replacement=await registeredRefundReplacement(rpc,r,p,finalized,candidate.tx_hash,onProgress)
        const consumed=replacement??await findNonceTransaction(rpc,finalized,p.recipient,nonce,BigInt(r.prepared_block),undefined,onProgress)
        superseded=Boolean(consumed&&consumed.hash.toLowerCase()!==candidate.tx_hash&&
          sameHash((await rpc.getBlock({blockNumber:finalized.number})).hash,finalized.hash))
        if(!superseded||((!knownNonce||actualDifferentNonce||replacementRequired||observed||receiptHistory.length>0)&&
          !await verifyRefundPayouts(rpc,r,p,finalized,consumed,candidate,undefined,onProgress)))return
      } else if(stale)return
      await sql.begin(async tx=>{
        const [current]=await tx`select id from refunds where id=${r.id} and scan_generation=${r.scan_generation}
          and expected_nonce=${r.expected_nonce} and status in ('submitted','confirming','recovery_required') for update`
        if(!current)return
        const [retired]=await tx`update refund_transaction_submissions set rejected_at=now() where refund_id=${r.id}
          and tx_hash=${candidate.tx_hash} and claim_generation=${candidate.claim_generation} and submitted_at=${candidate.submitted_at_exact}::timestamptz
          and rejected_at is null and completed_at is null
          and (not orphan_observed or ${replacementRequired&&superseded}) returning refund_id`
        if(!retired)return
        if(superseded)await tx`update refunds set observed_transfer_hash=null,observed_transfer_log_index=null,
          observed_transfer_block_number=null,observed_transfer_block_hash=null,scan_generation=scan_generation+1 where id=${r.id} and observed_transfer_hash=${candidate.tx_hash}
          and not observed_transfer_conflict`
        await tx`update refund_transaction_submissions set checked_at=null
          where refund_id=${r.id} and rejected_at is null and completed_at is null`
      })
      return
    }
    const tx=await rpc.getTransaction({hash:candidate.tx_hash})
    if(tx.hash?.toLowerCase()!==candidate.tx_hash||tx.blockHash?.toLowerCase()!==receipt.blockHash) return
    const identityMismatch=candidate.verified_sender&&(tx.from.toLowerCase()!==candidate.verified_sender||
      tx.nonce!==Number(candidate.verified_nonce))
    const afterPreparation=r.prepared_block!==null&&receipt.blockNumber>BigInt(r.prepared_block)
    const parties={token:p.token_address,from:p.recipient,to:p.payer,amount:r.amount}
    const evidence=afterPreparation?await receiptTransferEvidence(rpc,receipt,parties):null
    const coherentRevert=receipt.status==='reverted'&&receipt.logs.length===0
    if(identityMismatch||(evidence&&!evidence.matches)) {
      if(identityMismatch||evidence?.positive||coherentRevert)await sql.begin(async t=>{
        await t`select id from payments where id=${p.id} for update`
        const [current]=await t`select id from refunds where id=${r.id} and scan_generation=${r.scan_generation}
          and status in ('awaiting_signature','submitted','confirming','recovery_required') for update`
        if(!current)return
        const [active]=await t`select 1 from refund_transaction_submissions where refund_id=${r.id}
          and tx_hash=${candidate.tx_hash} and claim_generation=${candidate.claim_generation}
          and rejected_at is null and completed_at is null for update`
        if(!active)return
        if(evidence?.positive)await recordUnconfirmedPayout(t,r.chain_id,receipt,evidence.keys)
        if(coherentRevert)await recordReceipt(t,r.chain_id,candidate.tx_hash,receipt)
        await t`update refunds set status='recovery_required',scan_generation=scan_generation+1 where id=${r.id}`
      })
      return
    }
    const expectedSender=afterPreparation&&tx.from.toLowerCase()===p.recipient
    const sameNonce=expectedSender && tx.nonce===Number(r.expected_nonce)
    const exactCall=expectedSender && tx.to?.toLowerCase()===p.token_address && tx.value===0n
      && tx.input===refundData(p.payer,r.amount)
    const log=exactCall && matchingTransfer(receipt,parties)
    if(sameNonce) {
      const disputes=await sql.begin(async t=>{
        await t`select id from payments where id=${p.id} for update`
        const [current]=await t`select id from refunds where id=${r.id} and scan_generation=${r.scan_generation}
          and status in ('awaiting_signature','submitted','confirming','recovery_required') for update`
        if(!current)return null
        const [submission]=await t`select tx_hash from refund_transaction_submissions
          where refund_id=${r.id} and tx_hash=${candidate.tx_hash} and claim_generation=${candidate.claim_generation}
          and rejected_at is null and completed_at is null for update`
        if(!submission)return null
        const unconfirmed=await t`select tx_hash,block_number,block_hash,transfer_keys from settlement_unconfirmed_payouts
          where chain_id=${r.chain_id} and tx_hash=${candidate.tx_hash}`
        if(!evidence.positive&&unconfirmed.some(log=>sameHash(log.block_hash,receipt.blockHash)))return null
        const {inserted,markedDisputed}=await recordReceipt(t,r.chain_id,candidate.tx_hash,receipt)
        if(markedDisputed){
          await t`update refunds set status='recovery_required',scan_generation=scan_generation+1 where id=${r.id}`
          return null
        }
        const history=await t`select block_number,block_hash from settlement_receipt_observations
          where chain_id=${r.chain_id} and tx_hash=${candidate.tx_hash}
            and (block_hash<>${receipt.blockHash} or disputed_at is not null)`
        history.push(...unconfirmed.filter(log=>!evidence.positive||!compatiblePayoutObservation(log,receipt,evidence.keys)))
        if((inserted&&history.length)||(receipt.status==='reverted'&&receipt.logs.length)) {
          await t`update refunds set status='recovery_required',scan_generation=scan_generation+1 where id=${r.id}`
          if(inserted)await t`update refund_transaction_submissions set checked_at=null,scanned_through_block=null,scanned_through_hash=null
            where refund_id=${r.id} and tx_hash=${candidate.tx_hash}`
          return null
        }
        return history
      })
      if(!disputes)return
      if(disputes.length) {
        const finalized=await rpc.getBlock({blockTag:'finalized'})
        const [canonical,checkpoint,replaced]=await Promise.all([
          rpc.getBlock({blockNumber:receipt.blockNumber}),rpc.getBlock({blockNumber:finalized.number}),
          disputedBlocksReplaced(rpc,finalized,disputes),
        ])
        if(!replaced||finalized.number<receipt.blockNumber||!sameHash(canonical.hash,receipt.blockHash)||
          checkpoint.number!==finalized.number||!sameHash(checkpoint.hash,finalized.hash)) {
          await sql`update refunds set status='recovery_required',scan_generation=scan_generation+1
            where id=${r.id} and scan_generation=${r.scan_generation}
            and status in ('awaiting_signature','submitted','confirming','recovery_required')`
          return
        }
      }
    }
    if(receipt.status==='reverted'&&receipt.logs.length)return
    let observationSuperseded=false
    if(sameNonce&&r.observed_transfer_hash===candidate.tx_hash&&r.observed_transfer_block_hash&&
      !sameHash(r.observed_transfer_block_hash,receipt.blockHash)&&!r.observed_transfer_conflict) {
      const final=await rpc.getBlock({blockTag:'finalized'})
      const priorBlock=BigInt(r.observed_transfer_block_number)
      if(final.number<priorBlock||final.number<receipt.blockNumber)return
      const [prior,replacement,checkpoint]=await Promise.all([
        rpc.getBlock({blockNumber:priorBlock}),rpc.getBlock({blockNumber:receipt.blockNumber}),
        rpc.getBlock({blockNumber:final.number}),
      ])
      observationSuperseded=Boolean(checkpoint.number===final.number&&sameHash(checkpoint.hash,final.hash)&&
        prior.number===priorBlock&&replacedHash(prior.hash,r.observed_transfer_block_hash)&&
        includesReceipt(replacement,receipt))
    }
    let payoutReconciled=false
    if(sameNonce&&log) {
      const finalized=await rpc.getBlock({blockTag:'finalized'})
      payoutReconciled=await verifyRefundPayouts(rpc,r,p,finalized,tx,candidate,receipt,onProgress)
    }
    const positiveTransfers=positiveTokenTransfers(receipt,{token:p.token_address,from:p.recipient,to:p.payer})
    let safeToRelease=false
    let scannedThrough=null, scannedHash=null, scanWindow=null
    let conflictingTransfers=sameNonce&&!log?await unresolvedRefundTransfers(r,positiveTransfers):positiveTransfers
    if(sameNonce&&!log&&(!r.observed_transfer_hash||observationSuperseded)&&!conflictingTransfers.length) {
      const final=await rpc.getBlock({blockTag:'finalized'})
      const saved=r.scan_checkpoint?BigInt(r.scan_cursor):BigInt(r.prepared_block)
      if(final.number<saved||final.number<receipt.blockNumber||!await coversRefundScanTarget(rpc,final,r,candidate))return
      if(!includesReceipt(await rpc.getBlock({blockNumber:receipt.blockNumber}),receipt))return
      if(r.scan_checkpoint&&!sameHash((await rpc.getBlock({blockNumber:saved})).hash,r.scan_checkpoint)) {
        await sql.begin(async tx=>{
          const [owned]=await tx`select id from refunds where id=${r.id} and scan_generation=${r.scan_generation} for update`
          if(owned)await tx`update refund_transaction_submissions set scanned_through_block=null,scanned_through_hash=null
            where refund_id=${r.id} and tx_hash=${candidate.tx_hash} and claim_generation=${candidate.claim_generation}
              and scanned_through_block=${String(saved)}::bigint and scanned_through_hash=${r.scan_checkpoint}`
        })
        return
      }
      const start=saved+1n
      if(final.number>=receipt.blockNumber) {
        const parties={token:p.token_address,from:p.recipient,to:p.payer}
        const [page,nonce,finalNonce]=await Promise.all([
          readRefundLogBatch(rpc,parties,start,final,onProgress),
          rpc.getTransactionCount({address:p.recipient,blockTag:'pending'}),
          rpc.getTransactionCount({address:p.recipient,blockNumber:final.number}),
        ])
        if(!page)return
        const {end,before:pageEnd,logs}=page
        const unassigned=await unassignedRefundTransfers(sql,r,logs.filter(transfer=>transfer.args.value>0n))
        conflictingTransfers=await unresolvedRefundTransfers(r,unassigned)
        if(!await canonicalConflictLogs(rpc,conflictingTransfers,onProgress))return
        const head=await rpc.getBlock({blockNumber:final.number})
        const checkpoint=end===final.number?head:await rpc.getBlock({blockNumber:end})
        const cancellation=receipt.blockNumber===end?checkpoint:await rpc.getBlock({blockNumber:receipt.blockNumber})
        if(head.number!==final.number||!sameHash(head.hash,final.hash)||
          checkpoint.number!==end||!sameHash(checkpoint.hash,pageEnd.hash)||!includesReceipt(cancellation,receipt)||
          (r.scan_checkpoint&&!sameHash((await rpc.getBlock({blockNumber:saved})).hash,r.scan_checkpoint)))return
        scannedThrough=end
        scannedHash=pageEnd.hash.toLowerCase()
        safeToRelease=end===final.number&&conflictingTransfers.length===0&&nonce===finalNonce&&finalNonce>Number(r.expected_nonce)
        if(!conflictingTransfers.length)scanWindow={target:final,continueScan:end<final.number&&!safeToRelease}
      }
    }
    await sql.begin(async t=>{
      if((log&&sameNonce)||conflictingTransfers.length||(!sameNonce&&positiveTransfers.length))
        await t`select id from payments where id=${p.id} for update`
      const [current]=await t`select * from refunds where id=${r.id} for update`
      if(current.scan_generation!==r.scan_generation||
        !['awaiting_signature','submitted','confirming','recovery_required'].includes(current.status))return
      const [association]=await t`select wallet_associated,scanned_through_block,scanned_through_hash from refund_transaction_submissions
        where refund_id=${r.id} and tx_hash=${candidate.tx_hash} and claim_generation=${candidate.claim_generation}
          and rejected_at is null and completed_at is null for update`
      if(!association||association.scanned_through_block!==r.scan_cursor||association.scanned_through_hash!==r.scan_checkpoint)return
      if(!sameNonce) {
        const priorReceipts=await t`select block_hash,block_number,receipt_digest,disputed_at
          from settlement_receipt_observations where chain_id=${r.chain_id}
          and tx_hash=${candidate.tx_hash} and block_number>${r.prepared_block}::bigint`
        const priorPayouts=await t`select tx_hash,block_hash,block_number,transfer_keys from settlement_unconfirmed_payouts
          where chain_id=${r.chain_id} and tx_hash=${candidate.tx_hash} and block_number>${r.prepared_block}::bigint`
        const accounted=await t`select tx_hash,log_index,block_hash,transfer_amount,true as claimed from transfer_evidence
          where chain_id=${r.chain_id} and tx_hash=${candidate.tx_hash} and block_number=${String(receipt.blockNumber)}::bigint
            and refund_id is distinct from ${r.id}
          union all select tx_hash,log_index,block_hash,transfer_amount,false as claimed from refund_transfer_conflicts
          where chain_id=${r.chain_id} and refund_id=${r.id} and tx_hash=${candidate.tx_hash}
            and block_number=${String(receipt.blockNumber)}::bigint and resolved_at is not null`
        const unassigned=afterPreparation?transfersOutsideEvidence(positiveTransfers,accounted):[]
        const assignedKeys=parseEventLogs({abi:tokenAbi,eventName:'Transfer',logs:receipt.logs})
          .filter(log=>accounted.some(row=>row.log_index===log.logIndex&&sameHash(row.block_hash,log.blockHash)&&
            ((row.claimed&&row.transfer_amount===null)||String(row.transfer_amount)===String(log.args.value))))
          .map(payoutTransferKey)
        const unresolvedPayout=priorPayouts.some(prior=>BigInt(prior.block_number)!==receipt.blockNumber||
          !prior.transfer_keys.length||!compatiblePayoutObservation(prior,receipt,assignedKeys))
        const fingerprint=receiptFingerprint(receipt)
        const matchingHistory=priorReceipts.every(prior=>!prior.disputed_at&&prior.receipt_digest===fingerprint&&
          sameHash(prior.block_hash,receipt.blockHash)&&BigInt(prior.block_number)===receipt.blockNumber)
        let knownNonPayment=!receipt.logs.length&&!priorPayouts.length&&matchingHistory&&receipt.status==='reverted'
        if(receipt.status==='success'&&!positiveTransfers.length&&!priorPayouts.length&&priorReceipts.length&&matchingHistory) {
          const [cancellation]=await t`select 1 from refund_transaction_submissions s join refunds other on other.id=s.refund_id
            where s.chain_id=${r.chain_id} and s.tx_hash=${candidate.tx_hash} and s.refund_id<>${r.id}
              and other.status='failed' and other.source_address=${tx.from.toLowerCase()} and other.expected_nonce=${tx.nonce}
              and other.nonce_consumed_at is not null and s.wallet_associated and s.finalized_revert_at is not null
              and s.scanned_through_block>=${String(receipt.blockNumber)}::bigint limit 1`
          knownNonPayment=Boolean(cancellation)
        }
        const unrelated=assignedKeys.length>0&&!unassigned.length&&!unresolvedPayout&&!priorReceipts.some(prior=>prior.disputed_at)
        if(current.observed_transfer_hash===candidate.tx_hash||((priorReceipts.length||priorPayouts.length)&&!unrelated&&!knownNonPayment)) {
          const observedPayout=exactCall&&unassigned.length===1&&
            current.observed_transfer_hash===candidate.tx_hash&&
            current.observed_transfer_log_index===unassigned[0].logIndex&&
            sameHash(current.observed_transfer_block_hash,receipt.blockHash)&&unassigned[0].args.value===BigInt(r.amount)
          if(observedPayout)await recordUnconfirmedPayout(t,r.chain_id,receipt,unassigned.map(payoutTransferKey))
          else if(unassigned.length) {
            await recordRefundConflicts(t,r,unassigned)
            return
          }
          await t`update refunds set status='recovery_required',scan_generation=scan_generation+1 where id=${r.id}`
          return
        }
        // A refund may have gone out at another nonce. Its amount remains reserved.
        if(unassigned.length)await recordRefundConflicts(t,r,unassigned)
        await t`update refund_transaction_submissions set rejected_at=now()
          where refund_id=${r.id} and tx_hash=${candidate.tx_hash}`
        const [usable]=await t`select tx_hash from refund_transaction_submissions
          where refund_id=${r.id} and rejected_at is null limit 1`
        if(!usable&&['submitted','confirming'].includes(current.status)) {
          await t`update refunds set status='recovery_required' where id=${r.id}`
        }
        return
      }
      if(log) {
        if(current.observed_transfer_conflict)return
        if(current.observed_transfer_hash&&!observationSuperseded&&
          (current.observed_transfer_hash!==candidate.tx_hash||current.observed_transfer_log_index!==log.logIndex||
            (current.observed_transfer_block_hash&&!sameHash(current.observed_transfer_block_hash,receipt.blockHash))))return
        if(!current.observed_transfer_block_hash||observationSuperseded)await t`update refunds set
          observed_transfer_hash=${candidate.tx_hash},observed_transfer_log_index=${log.logIndex},
          observed_transfer_block_number=${String(receipt.blockNumber)},observed_transfer_block_hash=${receipt.blockHash},
          scan_generation=scan_generation+1 where id=${r.id}`
        if(!association.wallet_associated) {
          await t`update refunds set status='recovery_required' where id=${r.id}`
          return
        }
        if(!payoutReconciled)return
        const [conflict]=await t`select 1 from refund_transfer_conflicts where refund_id=${r.id} and resolved_at is null limit 1`
        if(conflict)return
        const [other]=await t`select 1 from refund_transaction_submissions where refund_id=${r.id}
          and tx_hash<>${candidate.tx_hash} and rejected_at is null and completed_at is null limit 1`
        if(other)return
        const [claimed]=await t`insert into transaction_candidates (chain_id,tx_hash,refund_id,route)
          values (${r.chain_id},${candidate.tx_hash},${r.id},'wallet') on conflict do nothing returning tx_hash`
        if(claimed) return recordOutcome({tx:t,p,r,candidate,receipt,log})
      }
      if(sameNonce&&!log) {
        if(observationSuperseded)await t`update refunds set observed_transfer_hash=null,observed_transfer_log_index=null,
          observed_transfer_block_hash=null,observed_transfer_block_number=null,scan_generation=scan_generation+1
          where id=${r.id}`
        await t`update refund_transaction_submissions set finalized_revert_at=coalesce(finalized_revert_at,now()),
          scanned_through_hash=coalesce(${scannedHash},scanned_through_hash),
          scanned_through_block=coalesce(${scannedThrough?.toString()??null}::bigint,scanned_through_block),
          scan_target_block=coalesce(${scanWindow?.target.number.toString()??null}::bigint,scan_target_block),
          scan_target_hash=coalesce(${scanWindow?.target.hash.toLowerCase()??null},scan_target_hash),
          scan_continue_at=case when ${scanWindow?.continueScan??false} then clock_timestamp() else null end
          where refund_id=${r.id} and tx_hash=${candidate.tx_hash}`
        if(conflictingTransfers.length)await recordRefundConflicts(t,r,conflictingTransfers)
      }
      if(safeToRelease&&association.wallet_associated&&(!current.observed_transfer_hash||observationSuperseded)&&!current.observed_transfer_conflict) {
        const [conflict]=await t`select 1 from refund_transfer_conflicts where refund_id=${r.id} and resolved_at is null limit 1`
        if(conflict)return
        const [other]=await t`select tx_hash from refund_transaction_submissions
          where refund_id=${r.id} and rejected_at is null and tx_hash<>${candidate.tx_hash} limit 1`
        if(!other) {
          await t`update refunds set status='failed',nonce_consumed_at=now() where id=${r.id}`
          await t`update refund_transaction_submissions set rejected_at=now()
            where refund_id=${r.id} and tx_hash=${candidate.tx_hash}`
          return
        }
      }
      trace('refund_recovery_required',{refund_id:r.id,chain_id:profile.chainId})
      await t`update refunds set status='recovery_required' where id=${r.id}`
      if(log) {
        await t`update refund_transaction_submissions set rejected_at=now()
          where refund_id=${r.id} and tx_hash=${candidate.tx_hash}`
      }
    })
  }
  async function recoverRefundNonce(chainId,onProgress) {
    const [refund]=await sql`update refunds set recovery_checked_at=now() where id=(
      select id from refunds where status='recovery_required' and first_delivered_at is not null and expected_nonce is not null
        and prepared_block is not null and (${chainId}::bigint is null or chain_id=${chainId})
        and (observed_transfer_hash is null or exists(
          select 1 from transfer_evidence e where e.chain_id=refunds.chain_id and e.refund_id is distinct from refunds.id
            and ((e.tx_hash=refunds.observed_transfer_hash and e.log_index=refunds.observed_transfer_log_index
              and e.block_hash=refunds.observed_transfer_block_hash)
              or exists(select 1 from refund_transfer_conflicts c where c.refund_id=refunds.id
                and c.resolved_at is null and c.tx_hash=e.tx_hash and c.log_index=e.log_index
                and c.block_hash=e.block_hash and c.transfer_amount=e.transfer_amount))
        ))
        and (recovery_checked_at is null or recovery_checked_at<now()-interval '2 minutes')
      order by recovery_checked_at nulls first limit 1 for update skip locked
    ) returning *`
    if(!refund)return
    if(refund.observed_transfer_hash||refund.observed_transfer_conflict)await sql.begin(async tx=>{
      const [current]=await tx`select * from refunds where id=${refund.id} and status='recovery_required' for update`
      if(!current)return
      const resolved=await tx`update refund_transfer_conflicts c set resolved_at=now()
        from transfer_evidence e where c.refund_id=${refund.id} and c.resolved_at is null
          and e.chain_id=c.chain_id and e.tx_hash=c.tx_hash and e.log_index=c.log_index
          and e.block_hash=c.block_hash and e.transfer_amount=c.transfer_amount
          and e.refund_id is distinct from c.refund_id returning c.tx_hash`
      const [primaryAssigned]=await tx`select 1 from transfer_evidence where chain_id=${refund.chain_id}
        and tx_hash=${current.observed_transfer_hash} and log_index=${current.observed_transfer_log_index}
        and block_hash=${current.observed_transfer_block_hash}
        and refund_id is distinct from ${refund.id}`
      if(!resolved.length&&!primaryAssigned)return
      const [remaining]=await tx`select tx_hash,log_index from refund_transfer_conflicts
        where refund_id=${refund.id} and resolved_at is null order by tx_hash,log_index limit 1`
      await tx`update refunds set
        observed_transfer_hash=case when ${Boolean(primaryAssigned)} then null else observed_transfer_hash end,
        observed_transfer_log_index=case when ${Boolean(primaryAssigned)} then null else observed_transfer_log_index end,
        observed_transfer_block_hash=case when ${Boolean(primaryAssigned)} then null else observed_transfer_block_hash end,
        observed_transfer_block_number=case when ${Boolean(primaryAssigned)} then null else observed_transfer_block_number end,
        observed_transfer_conflict=${Boolean(remaining)},observed_transfer_conflict_hash=${remaining?.tx_hash??null},
        observed_transfer_conflict_log_index=${remaining?.log_index??null},scan_generation=scan_generation+1 where id=${refund.id}`
      await tx`update refund_transaction_submissions set scanned_through_block=null,scanned_through_hash=null,checked_at=null where refund_id=${refund.id}`
    })
    const [payment]=await sql`select * from payments where id=${refund.payment_id}`
    const profile=findChain(config,payment.chain_id,payment.profile_version)
    if(!profile)return
    const rpc=getRpc(profile)
    if(await rpc.getChainId()!==profile.chainId)throw Error('chain_mismatch')
    const finalized=await rpc.getBlock({blockTag:'finalized'})
    const nonce=Number(refund.expected_nonce)
    if(await rpc.getTransactionCount({address:payment.recipient,blockNumber:finalized.number})<=nonce)return
    const consumed=await findNonceTransaction(rpc,finalized,payment.recipient,nonce,BigInt(refund.prepared_block),undefined,onProgress)
    if(consumed) await sql.begin(async tx=>{
      const [current]=await tx`select id from refunds where id=${refund.id} and status='recovery_required' for update`
      if(!current)return
      await tx`insert into refund_transaction_submissions(chain_id,tx_hash,refund_id,wallet_associated)
        values(${refund.chain_id},${consumed.hash.toLowerCase()},${refund.id},false)
        on conflict(refund_id,tx_hash) do update set rejected_at=null,checked_at=null
        where refund_transaction_submissions.rejected_at is not null`
    })
  }
  async function claimChainChecks(chainId) {
    return sql.begin(async tx=>{
      await tx`update checkout_sessions set session_token_box=null where id in (
        select id from checkout_sessions where session_token_box is not null and expires_at<=now()
        order by expires_at limit 100 for update skip locked
      )`
      await tx`update checkout_chain_checks set status='unavailable',lease_until=null,generation=generation+1,
        observed_at=now(),result=null where id in (
          select c.id from checkout_chain_checks c join checkout_sessions s on s.id=c.session_id
          where s.expires_at<=now() and c.status in ('queued','running')
            and (${chainId}::bigint is null or c.chain_id=${chainId})
          order by c.requested_at limit 100 for update of c skip locked
        )`
      const rows=await tx`select c.* from checkout_chain_checks c join checkout_sessions s on s.id=c.session_id
        where s.expires_at>now() and (c.status='queued' or (c.status='running' and c.lease_until<now()))
          and (${chainId}::bigint is null or c.chain_id=${chainId})
        order by c.requested_at limit 4 for update of c skip locked`
      for(const row of rows) {
        await tx`update checkout_chain_checks set status='running',lease_until=clock_timestamp()+interval '90 seconds',
          generation=generation+1 where id=${row.id}`
        row.generation++
      }
      return rows
    })
  }
  async function processChainCheck(job) {
    const [payment]=await sql`select * from payments where id=${job.payment_id} and chain_id=${job.chain_id}`
    const profile=payment&&findChain(config,payment.chain_id,payment.profile_version)
    if(!profile)throw Error('chain_config_unavailable')
    const rpc=getRpc(profile)
    if(await rpc.getChainId()!==profile.chainId)throw Error('chain_mismatch')
    if(job.kind==='allowance') {
      const readAllowance=blockNumber=>rpc.readContract({address:payment.token_address,abi:tokenAbi,
        functionName:'allowance',args:[job.wallet,profile.permit2],blockNumber})
      const checkpoint=await rpc.getBlock({blockTag:'finalized'})
      if(typeof checkpoint.number!=='bigint'||!/^0x[0-9a-f]{64}$/i.test(checkpoint.hash??''))throw Error('allowance_finality_unavailable')
      const allowance=await readAllowance(checkpoint.number)
      const approval_required=allowance<BigInt(payment.amount)
      let approval_status=null
      if(job.approval_tx_hash&&approval_required) {
        const checked=await inspectReceipt(rpc,job.approval_tx_hash)
        if(['unfinalized','inconsistent'].includes(checked.status)||
          (checked.receipt&&checked.receipt.blockNumber>checkpoint.number))approval_status='pending'
        else if(!checked.receipt) {
          const pending=await rpc.getTransaction({hash:job.approval_tx_hash}).catch(error=>{
            if(error.name==='TransactionNotFoundError')return null
            throw error
          })
          approval_status=pending?'pending':'not_found'
        } else if(checked.receipt.from.toLowerCase()!==job.wallet||
          checked.receipt.to?.toLowerCase()!==payment.token_address)approval_status='mismatch'
        else approval_status=checked.receipt.status==='reverted'?'reverted':'mined'
      }
      const canonical=await rpc.getBlock({blockNumber:checkpoint.number})
      if(canonical.number!==checkpoint.number||!sameHash(canonical.hash,checkpoint.hash))throw Error('allowance_finality_changed')
      await sql`update checkout_chain_checks set status='complete',observed_at=now(),lease_until=null,
        result=${sql.json({allowance:String(allowance),approval_required,approval_status})}
        where id=${job.id} and generation=${job.generation} and status='running' and lease_until>clock_timestamp()`
      return
    }
    const [session]=await sql`select r.id as refund_id,r.amount from checkout_sessions s
      join refunds r on r.id=s.refund_id and r.payment_id=s.payment_id
      where s.id=${job.session_id} and s.payment_id=${payment.id}`
    if(!session?.refund_id||job.wallet!==payment.recipient||payment.status!=='confirmed')throw Error('refund_context_mismatch')
    const checkpoint=await rpc.getBlock({blockTag:'finalized'})
    let block=checkpoint.number
    const [nonce,blockNonce,code,nativeBalance]=await Promise.all([
      rpc.getTransactionCount({address:job.wallet,blockTag:'pending'}),
      rpc.getTransactionCount({address:job.wallet,blockNumber:block}),
      rpc.getCode({address:job.wallet,blockTag:'latest'}),
      rpc.getBalance({address:job.wallet,blockTag:'latest'}),
    ])
    let reason=code&&code!=='0x'?'refund_source_unsupported':null
    if(!reason) {
      const [gasPrice,tokenBalance]=await Promise.all([rpc.getGasPrice(),rpc.readContract({
        address:payment.token_address,abi:tokenAbi,functionName:'balanceOf',args:[job.wallet],
      })])
      if(nativeBalance===0n||nativeBalance<21_000n*gasPrice)reason='refund_source_unfunded'
      else if(tokenBalance<BigInt(session.amount))reason='refund_token_balance_insufficient'
      else {
        try {
          const transaction={account:job.wallet,to:payment.token_address,data:refundData(payment.payer,session.amount),value:0n}
          const [gas,result]=await Promise.all([rpc.estimateGas(transaction),rpc.call(transaction)])
          if(result.data&&result.data!=='0x'&&result.data!=='0x'+'0'.repeat(63)+'1')reason='refund_transfer_unavailable'
          else if(nativeBalance<(gas*12n/10n)*gasPrice)reason='refund_source_unfunded'
        } catch(error) {
          const cause=error.walk?.(value=>['InsufficientFundsError','ExecutionRevertedError','ContractFunctionRevertedError'].includes(value.name))
          if(cause?.name==='InsufficientFundsError')reason='refund_source_unfunded'
          else if(['ExecutionRevertedError','ContractFunctionRevertedError'].includes(cause?.name))reason='refund_transfer_unavailable'
          else throw error
        }
      }
    }
    if(!reason) {
      const latest=await rpc.getBlock({blockTag:'finalized'})
      const [finalizedNonce,pendingNonce,canonical]=await Promise.all([
        rpc.getTransactionCount({address:job.wallet,blockNumber:latest.number}),
        rpc.getTransactionCount({address:job.wallet,blockTag:'pending'}),
        rpc.getBlock({blockNumber:latest.number}),
      ])
      if(latest.number<block||canonical.number!==latest.number||!sameHash(canonical.hash,latest.hash)||finalizedNonce!==nonce||pendingNonce!==nonce) {
        reason='refund_nonce_unavailable'
      } else block=latest.number
    }
    const checkedAt=new Date()
    await sql.begin(async tx=>{
      await tx`select id from payments where id=${payment.id} for update`
      const [owned]=await tx`select id from checkout_chain_checks where id=${job.id} and generation=${job.generation}
        and status='running' and lease_until>clock_timestamp() for update`
      if(!owned)return
      const conflict=await hasRefundConflict(tx,payment.id)
      const result=conflict?{reason:'refund_reconciliation_required'}:reason?{reason}:{}
      if(!result.reason) {
        await tx`select pg_advisory_xact_lock(hashtextextended(${'refund:'+payment.chain_id+':'+job.wallet},0))`
        const [refund]=await tx`select * from refunds where id=${session.refund_id}
          and payment_id=${payment.id} and chain_id=${payment.chain_id} and source_address=${job.wallet} for update`
        if(refund&&['requested','awaiting_signature','recovery_required'].includes(refund.status)) {
          const [candidate]=await tx`select tx_hash from refund_transaction_submissions where refund_id=${refund.id} limit 1`
          const [existing]=await tx`select id from refunds where chain_id=${payment.chain_id}
            and source_address=${job.wallet} and id<>${refund.id} and (status in ('awaiting_signature','submitted','confirming')
              or (expected_nonce=${nonce} and (status='recovery_required' or nonce_consumed_at is not null)))`
          const reserved=refund.expected_nonce!==null&&nonce===Number(refund.expected_nonce)
          const clean=!refund.first_delivered_at&&!refund.observed_transfer_hash&&!refund.observed_transfer_conflict&&!candidate
          const staleReservation=refund.prepared_block!==null&&(block<BigInt(refund.prepared_block)||
            (!reserved&&(block===BigInt(refund.prepared_block)||nonce<Number(refund.expected_nonce))))
          const [eligible]=await tx`select 1 from checkout_chain_checks c join checkout_sessions s on s.id=c.session_id
            where c.id=${job.id} and c.lease_until>clock_timestamp() and s.expires_at>clock_timestamp()`
          if(!eligible) {
            await tx`update checkout_chain_checks set status='unavailable',lease_until=null,result=null where id=${job.id}`
            return
          }
          if(existing||nonce!==blockNonce||!clean||staleReservation)result.reason='refund_nonce_unavailable'
          else await tx`update refunds set status='awaiting_signature',expected_nonce=${nonce},
            prepared_block=${String(block)},prepared_at=clock_timestamp() where id=${refund.id}`
        }
      }
      if(!result.reason) {
        const [prepared]=await tx`select expected_nonce,prepared_block from refunds
          where id=${session.refund_id} and status='awaiting_signature'`
        if(prepared) {
          result.nonce=String(prepared.expected_nonce)
          result.prepared_block=String(prepared.prepared_block)
        }
      }
      await tx`update checkout_chain_checks set status='complete',observed_at=${checkedAt},lease_until=null,
        result=${tx.json(result)} where id=${job.id}`
    })
  }
  async function processChainChecks(chainId=null) {
    const jobs=await claimChainChecks(chainId)
    await Promise.all(jobs.map(async job=>{
      try { await processChainCheck(job) }
      catch {
        trace('checkout_chain_check_deferred',{check_id:job.id,chain_id:Number(job.chain_id),kind:job.kind})
        await sql`update checkout_chain_checks set status='unavailable',observed_at=now(),lease_until=null,result=null
          where id=${job.id} and generation=${job.generation} and status='running'`
      }
    }))
  }
  async function publishEvents() {
    const enabled=config.services.filter(service=>service.webhookUrl&&service.webhookSecret).map(service=>service.id)
    if(enabled.length===0)return
    const events=await sql.begin(async tx=>{
      const rows=await tx`select e.* from unnest(${enabled}::text[]) merchant(id)
        cross join lateral (
          select id,row_number() over (order by next_attempt,id) as priority from outbox_events
          where integration_id=merchant.id and delivered_at is null and next_attempt<=now()
          order by next_attempt,id limit 8
        ) ranked
        join outbox_events e on e.id=ranked.id
        where e.delivered_at is null and e.next_attempt<=now()
        order by ranked.priority,e.next_attempt,e.id limit 8 for update of e skip locked`
      for(const row of rows) await tx`update outbox_events set attempts=attempts+1,
        next_attempt=now()+make_interval(secs=>least(3600,60*power(2,least(attempts,6))*(0.8+random()*0.4)))
        where id=${row.id}`
      return rows
    })
    await Promise.all(events.map(async event=>{
      const svc=config.services.find(s=>s.id===event.integration_id)
      if(!svc?.webhookUrl)return
      const body=JSON.stringify(event.body), timestamp=String(Math.floor(Date.now()/1000))
      const signature=createHmac('sha256',svc.webhookSecret).update(timestamp+'.'+body).digest('hex')
      try {
        const res=await fetch(svc.webhookUrl,{method:'POST',headers:{'Content-Type':'application/json',
          'X-Payment-Event':event.id,'X-Payment-Timestamp':timestamp,'X-Payment-Signature':signature},
          body,signal:AbortSignal.timeout(5000),redirect:'error'})
        await res.body?.cancel().catch(()=>{})
        if(res.ok) await sql`update outbox_events set delivered_at=now() where id=${event.id}`
      } catch { trace('event_delivery_pending',{event_id:event.id}) }
    }))
  }
  // Alternate due classes per chain. Historical reconciliation has its own queue.
  const preferDeferred=new Set()
  async function processPaymentQueue(chainId=null,historical=false,onProgress){
    const deferredFirst=!historical&&preferDeferred.has(chainId)
    const attempt=await claim(chainId,historical,deferredFirst)??(!historical?await claim(chainId,false,!deferredFirst):null)
    if(!historical) {
      if(!attempt||attempt.budget_deferred)preferDeferred.delete(chainId)
      else preferDeferred.add(chainId)
    }
    if(attempt) try { await processPayment(attempt,onProgress) } catch {
      trace('payment_processing_deferred',{payment_id:attempt.payment_id,chain_id:Number(attempt.chain_id)})
      await defer(attempt,attempt.status==='reconciling'?'reconciling':undefined)
    }
  }
  async function processRefundQueue(chainId=null,onProgress){
    await sql`with due as (
      select r.id from refunds r where r.status in ('awaiting_signature','recovery_required')
        and r.prepared_at<clock_timestamp()-interval '20 minutes' and (${chainId}::bigint is null or r.chain_id=${chainId})
        and r.first_delivered_at is null and r.observed_transfer_hash is null
        and not exists(select 1 from refund_transaction_submissions s where s.refund_id=r.id
          and (s.wallet_associated or s.rejected_at is null))
      order by r.prepared_at,r.id limit 50 for update of r skip locked
    )
    update refunds r set status='requested',expected_nonce=null,prepared_block=null,prepared_at=null
      from due where r.id=due.id`
    // Keep the refund amount reserved until a receipt resolves it. Release only the shared
    // wallet slot so an abandoned checkout does not stop every other refund for this wallet.
    await sql`with due as (
      select id from refunds where status in ('awaiting_signature','submitted','confirming')
        and ((first_delivered_at is not null and first_delivered_at<clock_timestamp()-interval '5 minutes')
          or (first_delivered_at is null and prepared_at<clock_timestamp()-interval '20 minutes'))
        and (${chainId}::bigint is null or chain_id=${chainId})
      order by coalesce(first_delivered_at,prepared_at),id limit 50 for update skip locked
    )
    update refunds r set status='recovery_required' from due where r.id=due.id`
    await recoverRefundNonce(chainId,onProgress).catch(()=>trace('refund_nonce_recovery_deferred',{}))
    const candidates=await sql`with due as (
      select c.refund_id,c.tx_hash from refund_transaction_submissions c join refunds r on r.id=c.refund_id
      cross join lateral (values(coalesce(c.scan_continue_at,c.checked_at+case
        when c.submitted_at<now()-interval '30 minutes' then interval '2 minutes' else interval '30 seconds' end,
        c.submitted_at))) as schedule(at)
      where r.status in ('submitted','confirming','recovery_required') and c.rejected_at is null and c.completed_at is null
        and (${chainId}::bigint is null or r.chain_id=${chainId})
        and (c.checked_at is null or schedule.at<=now())
      order by schedule.at,c.refund_id,c.tx_hash limit 3 for update of c skip locked
    )
    update refund_transaction_submissions c set checked_at=now(),scan_continue_at=null,
      claim_generation=c.claim_generation+1 from due
      where c.refund_id=due.refund_id and c.tx_hash=due.tx_hash
      returning c.*,c.submitted_at::text as submitted_at_exact`
    for(const candidate of candidates) {
      try { await processRefund(candidate,onProgress); onProgress?.() } catch { trace('refund_processing_deferred',{refund_id:candidate.refund_id}) }
    }
  }
  async function processSettlement() {
    await processPaymentQueue()
    await processPaymentQueue(null,true)
    await processRefundQueue()
  }
  return {publishEvents,processChainChecks,processPaymentQueue,processRefundQueue,processSettlement,async tick(){
    await processChainChecks()
    await processSettlement()
  }}
}
