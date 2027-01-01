import { createPublicClient, defineChain, encodeFunctionData, http, parseAbi, parseEventLogs, verifyTypedData } from 'viem'

import { permitMessage } from './permit-message.mjs'
export { permitMessage } from './permit-message.mjs'

export const tokenAbi = parseAbi([
  'function balanceOf(address account) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function allowance(address owner,address spender) view returns (uint256)',
  'function approve(address spender,uint256 amount) returns (bool)',
  'function transfer(address recipient,uint256 amount) returns (bool)',
  'event Transfer(address indexed from,address indexed to,uint256 value)',
])
export const permitAbi = parseAbi(['struct TokenPermissions { address token; uint256 amount; }',
  'struct PermitTransferFrom { TokenPermissions permitted; uint256 nonce; uint256 deadline; }',
  'struct SignatureTransferDetails { address to; uint256 requestedAmount; }',
  'function permitWitnessTransferFrom(PermitTransferFrom permit,SignatureTransferDetails transferDetails,address owner,bytes32 witness,string witnessTypeString,bytes signature)',
  'function nonceBitmap(address,uint256) view returns (uint256)',
])
const witnessSuffix = 'PaymentWitness witness)PaymentWitness(bytes32 paymentId,address recipient,uint256 amount)TokenPermissions(address token,uint256 amount)'

export const checkSignature = (payment, permit, signature) => verifyTypedData({ ...permitMessage(payment,permit), address: permit.payer, signature })
export async function permitData(payment, permit, signature) {
  const { hashStruct } = await import('viem')
  const { message, types } = permitMessage(payment, permit)
  const witness = hashStruct({ data: message.witness, primaryType: 'PaymentWitness', types: { PaymentWitness: types.PaymentWitness } })
  return encodeFunctionData({ abi: permitAbi, functionName: 'permitWitnessTransferFrom', args: [
    { permitted: message.permitted, nonce: BigInt(permit.nonce), deadline: BigInt(permit.deadline) },
    { to: payment.recipient, requestedAmount: BigInt(payment.amount) }, permit.payer, witness, witnessSuffix, signature,
  ] })
}

export const getClient = c => createPublicClient({
  chain: defineChain({ id:c.chainId, name:'EVM '+c.chainId, nativeCurrency:{ name:'Gas', decimals:18, symbol:'BNB' },
    rpcUrls:{default:{http:[c.rpc]}} }),
  transport: http(c.rpc,{timeout:6000,retryCount:0}),
})
export const refundData = (payer, amount) => encodeFunctionData({abi:tokenAbi,functionName:'transfer',args:[payer,BigInt(amount)]})
export function positiveTokenTransfers(receipt,{token,from,to}) {
  return parseEventLogs({abi:tokenAbi,eventName:'Transfer',logs:receipt.logs}).filter(log=>
    log.address.toLowerCase()===token&&log.args.from?.toLowerCase()===from&&
    log.args.to?.toLowerCase()===to&&log.args.value>0n)
}
export function matchingTransfer(receipt, parties) {
  if(receipt.status!=='success')return null
  const transfers=positiveTokenTransfers(receipt,parties)
  return transfers.length===1&&transfers[0].args.value===BigInt(parties.amount)?transfers[0]:null
}
export function positiveTokenTransfer(receipt,parties) {
  return positiveTokenTransfers(receipt,parties)[0]
}
export async function inspectReceipt(client, hash) {
  const receipt = await client.getTransactionReceipt({ hash }).catch(error => {
    if (error.name === 'TransactionReceiptNotFoundError') return null
    throw error
  })
  if (!receipt) return {status:'missing'}
  const transactionHash=receipt.transactionHash.toLowerCase(), blockHash=receipt.blockHash?.toLowerCase()
  if (transactionHash!==hash.toLowerCase()||!/^0x[0-9a-f]{64}$/.test(blockHash??'')||receipt.logs.some(log=>
    log.removed || log.transactionHash?.toLowerCase()!==transactionHash || log.blockHash?.toLowerCase()!==blockHash ||
    log.blockNumber!==receipt.blockNumber||!Number.isInteger(log.logIndex)||log.logIndex<0)) throw Error('receipt_identity_mismatch')
  const normalized={...receipt,transactionHash,blockHash,logs:receipt.logs.map(log=>({...log,transactionHash,blockHash}))}
  if(!['success','reverted'].includes(receipt.status))return {status:'inconsistent',pendingReceipt:normalized}
  const pending={status:'unfinalized',pendingReceipt:normalized}
  try {
    const head = await client.getBlock({ blockTag:'finalized' })
    if(typeof head.number!=='bigint'||!/^0x[0-9a-f]{64}$/i.test(head.hash??''))return pending
    if (head.number < receipt.blockNumber) return pending
    const canonical = await client.getBlock({ blockNumber:receipt.blockNumber })
    const checkpoint = head.number===receipt.blockNumber?canonical:await client.getBlock({blockNumber:head.number})
    if(canonical.number!==receipt.blockNumber||!/^0x[0-9a-f]{64}$/i.test(canonical.hash??''))return {...pending,status:'inconsistent'}
    if(checkpoint.number!==head.number||checkpoint.hash?.toLowerCase()!==head.hash.toLowerCase())return pending
    if(canonical.hash.toLowerCase()!==blockHash)return {status:'orphaned',orphanBlockHash:blockHash}
    if(!canonical.transactions?.some(tx=>(typeof tx==='string'?tx:tx.hash)?.toLowerCase()===hash.toLowerCase())) {
      return {...pending,status:'inconsistent'}
    }
  } catch {
    // Preserve identity-checked payout evidence until the chain view recovers.
    return pending
  }
  return {status:'finalized',receipt:normalized}
}

export async function finalizedReceipt(client,hash) {
  return (await inspectReceipt(client,hash)).receipt??null
}
