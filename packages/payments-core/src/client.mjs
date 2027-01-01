import { createHmac, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { address, amount, chainId, hash } from './config.mjs'

const eventSchema=z.object({
  event_id:z.uuid(), type:z.enum(['payment.confirmed','refund.confirmed']),
  integration_id:z.string().regex(/^[a-z0-9-]+$/).optional(), payment_id:z.uuid(), order_id:z.string().min(1), chain_id:chainId, token_address:address,
  tx_hash:hash, confirmed_at:z.iso.datetime().optional(), amount, refund_id:z.uuid().optional(), confirmed_refund_amount:amount.optional(),
}).strict().refine(event=>event.type==='refund.confirmed'
  ? Boolean(event.refund_id)&&(!event.confirmed_refund_amount||BigInt(event.confirmed_refund_amount)>=BigInt(event.amount))
  : !event.refund_id&&!event.confirmed_refund_amount)

export function verifyPaymentsEvent({body,signature,timestamp,eventId,secret,integrationId,now=Date.now()}) {
  if(typeof body!=='string'||body.length>32768||typeof signature!=='string'||!(/^[0-9a-f]{64}$/i.test(signature))||
    typeof timestamp!=='string'||!/^\d{10}$/.test(timestamp)||Math.abs(now-Number(timestamp)*1000)>300000||!secret) {
    throw Error('invalid_payments_webhook')
  }
  const expected=createHmac('sha256',secret).update(timestamp+'.'+body).digest()
  if(!timingSafeEqual(expected,Buffer.from(signature,'hex'))) throw Error('invalid_payments_webhook')
  const payload=eventSchema.parse(JSON.parse(body))
  if(payload.event_id!==eventId||payload.integration_id!==integrationId) throw Error('invalid_payments_webhook')
  return payload
}

// This is a backend client. The integration key belongs with the service that owns the order.
export function paymentsClient({baseUrl,apiKey,fetcher=fetch}) {
  const origin=new URL(baseUrl)
  const local = origin.protocol==='http:' && ['127.0.0.1','localhost'].includes(origin.hostname)
  const privateGateway = ['http://gateway.payments-develop.internal:4407','http://gateway.payments-production.internal:4407'].includes(origin.origin)
  if(origin.username || origin.password || (origin.protocol!=='https:' && !local && !privateGateway)) {
    throw Error('invalid_payments_gateway_url')
  }
  if(!apiKey)throw Error('missing_payments_api_key')
  const pathId=value=>z.uuid().parse(value)
  async function request(path,method,body,key) {
    const headers={Authorization:'Bearer '+apiKey}
    if(method==='POST'){
      if(!key)throw Error('missing_idempotency_key')
      headers['Content-Type']='application/json'
      headers['Idempotency-Key']=key
    }
    const response=await fetcher(new URL(path,origin),{method,headers,redirect:'error',
      signal:AbortSignal.timeout(10000),...(body!==undefined?{body:JSON.stringify(body)}:{})})
    if(!response.ok) {
      const problem=await response.json().catch(()=>null)
      throw Object.assign(Error('payments_request_failed'),{status:response.status,code:problem?.code})
    }
    return response.json()
  }
  return {
    createPayment(input,key){return request('/v1/payments','POST',input,key)},
    getPayment(id){return request('/v1/payments/'+pathId(id),'GET')},
    checkout(id,key,input={}){return request('/v1/payments/'+pathId(id)+'/checkout-sessions','POST',input,key)},
    refund(id,input,key){return request('/v1/payments/'+pathId(id)+'/refunds','POST',input,key)},
    refundCheckout(id,key){return request('/v1/refunds/'+pathId(id)+'/checkout-sessions','POST',{},key)},
    cancelRefund(id,key){return request('/v1/refunds/'+pathId(id)+'/cancellations','POST',{},key)},
    getRefund(id){return request('/v1/refunds/'+pathId(id),'GET')},
  }
}
