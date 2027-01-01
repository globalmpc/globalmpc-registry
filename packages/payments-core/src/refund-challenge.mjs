export function refundChallenge({origin,chainId,refundId,sessionId,source,recipient,token,amount,expiresAt},kind,txHash) {
  const associate=kind==='associate'
  return [
    associate?`Associate a refund transaction for ${origin}`:`Authorize refund preparation for ${origin}`,
    associate?'This signature links one transaction hash to this refund.':'This signature does not send a transaction.',
    `Chain: ${chainId}`,`Refund: ${refundId}`,`Checkout: ${sessionId}`,
    `From: ${source}`,`To: ${recipient}`,`Token: ${token}`,`Amount (base units): ${amount}`,
    `Expires: ${new Date(expiresAt).toISOString()}`,
    ...(txHash?[`Transaction hash: ${txHash}`]:[]),
  ].join('\n')
}
