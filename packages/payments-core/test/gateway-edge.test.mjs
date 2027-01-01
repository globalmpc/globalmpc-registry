import { expect, test } from 'vitest'
import { digest } from '../src/config.mjs'
import { buildGateway } from '../../../apps/payments-gateway/src/server.mjs'

test('public edge serves session routes while the merchant API stays on the private origin', async () => {
  const edgeHost = 'dev-widget.globalmpc.tech'
  const app = await buildGateway({
    config: { widgetOrigin: 'https://' + edgeHost, services: [] },
    sessionKey: 'a'.repeat(32),
    edgeHost,
  })
  try {
    const publicHeaders = { host: edgeHost }
    const privateHeaders = { host: 'gateway.payments-develop.internal:4407' }
    const sessionId = 'e74d8667-02cd-4431-916e-743ab91ea85a'
    for (const path of ['/v1/checkout-sessions/', '/v1/refund-checkout-sessions/']) {
      const response = await app.inject({ url: path + sessionId, headers: publicHeaders })
      expect(response.statusCode).toBe(401)
      expect(response.headers['cache-control']).toBe('no-store')
    }
    for (const path of ['/v1/payments', '/v1/payments/' + sessionId + '/refunds']) {
      expect((await app.inject({ method: 'POST', url: path, headers: publicHeaders })).statusCode).toBe(404)
      expect((await app.inject({ method: 'POST', url: path, headers: privateHeaders })).statusCode).toBe(401)
    }
  } finally {
    await app.close()
  }
})

test('read and write credentials cannot start a refund checkout without the checkout scope', async () => {
  const apiKey = 'read-and-write-fixture'.repeat(2)
  const app = await buildGateway({
    config: { widgetOrigin: 'https://dev-widget.globalmpc.tech', services: [{
      id: 'merchant',
      credentials: [{ apiKey, scopes: ['payments:read', 'refunds:write'] }],
    }] },
    sessionKey: 'a'.repeat(32),
  })
  try {
    const response = await app.inject({
      method: 'POST', url: '/v1/refunds/e74d8667-02cd-4431-916e-743ab91ea85a/checkout-sessions',
      headers: { authorization: 'Bearer ' + apiKey },
      payload: {},
    })
    expect(response.statusCode).toBe(403)
    expect(response.json().code).toBe('payments_scope_required')
  } finally {
    await app.close()
  }
})

test('invalid checkout tokens share a pre-database ingress limit across public routes', async () => {
  let lookups=0
  const app = await buildGateway({
    sql: async () => { lookups++; return [] },
    config: { widgetOrigin: 'https://dev-widget.globalmpc.tech', services: [] },
    sessionKey: 'a'.repeat(32),
  })
  try {
    const sessionId='e74d8667-02cd-4431-916e-743ab91ea85a'
    const paths=['/v1/checkout-sessions/','/v1/refund-checkout-sessions/']
    for(let attempt=0;attempt<600;attempt++) {
      const headers={authorization:'Bearer '+'z'.repeat(43),'x-forwarded-for':'192.0.2.'+(attempt%255)}
      expect((await app.inject({url:paths[attempt%2]+sessionId,headers})).statusCode).toBe(401)
    }
    const limited=await app.inject({url:paths[0]+sessionId,headers:{authorization:'Bearer '+'z'.repeat(43)}})
    expect(limited.statusCode).toBe(429)
    expect(limited.headers['retry-after']).toBeDefined()
    expect(lookups).toBe(600)
  } finally {
    await app.close()
  }
})

test('refund mutation limit applies per authenticated session with a previously issued token', async () => {
  const sessions=['e74d8667-02cd-4431-916e-743ab91ea85a','3fbc87e1-4ad1-45d1-9add-013dad5cf19a']
  const oldToken='z'.repeat(43)
  const app=await buildGateway({
    sql:async (query,sessionId,tokenHash)=>{
      if(query[0].includes('checkout_sessions')) {
        return sessions.includes(sessionId)&&tokenHash===digest(oldToken)?[{
          id:sessionId,expires_at:new Date(Date.now()+60_000),refund_id:sessionId,payment_id:sessionId,
        }]:[]
      }
      return [{}]
    },
    config:{widgetOrigin:'https://dev-widget.globalmpc.tech',services:[]},
    sessionKey:'a'.repeat(32),
  })
  const submit=(sessionId,path)=>app.inject({
    method:'POST',url:'/v1/refund-checkout-sessions/'+sessionId+'/'+path,
    headers:{authorization:'Bearer '+oldToken},payload:{},
  })
  try {
    for(let attempt=0;attempt<45;attempt++) {
      expect((await submit(sessions[0],attempt%2?'transaction-requests':'transaction-candidates')).statusCode).toBe(400)
    }
    const limited=await submit(sessions[0],'transaction-requests')
    expect(limited.statusCode).toBe(429)
    expect(limited.headers['retry-after']).toBeDefined()
    expect((await submit(sessions[1],'transaction-requests')).statusCode).toBe(400)
  } finally {
    await app.close()
  }
})

test('trusted CloudFront viewers have separate budgets behind one origin connection', async () => {
  const edgeHost='dev-widget.globalmpc.tech', edgeProof='fixture-origin-proof'
  let lookups=0
  const app=await buildGateway({
    sql:async()=>{lookups++;return []},
    config:{widgetOrigin:'https://'+edgeHost,services:[]},
    sessionKey:'a'.repeat(32),edgeHost,edgeProof,
  })
  const submit=(client,proof)=>app.inject({
    url:'/v1/checkout-sessions/e74d8667-02cd-4431-916e-743ab91ea85a',
    headers:{host:edgeHost,authorization:'Bearer '+'z'.repeat(43),'x-payments-client-ip':client,
      ...(proof?{'x-payments-origin-proof':proof}:{})},
  })
  try {
    expect((await submit('2001:db8::1')).statusCode).toBe(404)
    expect((await submit('192.0.2.1, 192.0.2.2',edgeProof)).statusCode).toBe(404)
    expect(lookups).toBe(0)
    for(let attempt=0;attempt<600;attempt++) {
      expect((await submit('2001:db8::1',edgeProof)).statusCode).toBe(401)
    }
    expect((await submit('2001:db8::1',edgeProof)).statusCode).toBe(429)
    expect((await submit('192.0.2.2',edgeProof)).statusCode).toBe(401)
    expect(lookups).toBe(601)
  } finally {
    await app.close()
  }
})
