const witnessType = [
  { name: 'paymentId', type: 'bytes32' }, { name: 'recipient', type: 'address' }, { name: 'amount', type: 'uint256' },
]
const permissionType = [{ name: 'token', type: 'address' }, { name: 'amount', type: 'uint256' }]

export function permitMessage(payment, permit) {
  return {
    domain: { name: 'Permit2', chainId: Number(payment.chain_id), verifyingContract: permit.permit2_address },
    primaryType: 'PermitWitnessTransferFrom',
    types: {
      EIP712Domain: [{ name:'name',type:'string' }, { name:'chainId',type:'uint256' },
        { name:'verifyingContract',type:'address' }],
      TokenPermissions: permissionType,
      PaymentWitness: witnessType,
      PermitWitnessTransferFrom: [
        { name:'permitted',type:'TokenPermissions' }, { name:'spender',type:'address' },
        { name:'nonce',type:'uint256' }, { name:'deadline',type:'uint256' }, { name:'witness',type:'PaymentWitness' },
      ],
    },
    message: {
      permitted: { token: payment.token_address, amount: payment.amount },
      spender: permit.spender, nonce: String(permit.nonce), deadline: String(permit.deadline),
      witness: { paymentId: '0x'+payment.id.replaceAll('-', '').padStart(64,'0'), recipient: payment.recipient, amount: payment.amount },
    },
  }
}
