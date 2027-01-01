import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { db, envelope, seedConfig } from '../src/config.mjs'
import { buildGateway } from '../../../apps/payments-gateway/src/server.mjs'

const url = process.env.PAYMENTS_TEST_RETURN_DATABASE_URL
test('checkout scopes return URLs to the owning service and checks revocation after confirmation', {skip: !url}, async t => {
  const sql = db(url)
  t.after(() => sql.end())
  const migrations=new URL('../db/',import.meta.url)
  for (const filename of readdirSync(migrations).filter(name=>name.endsWith('.sql')).sort()) {
    await sql.unsafe(readFileSync(new URL(filename,migrations),'utf8')).simple()
  }
  const buyer = '0x' + '12'.repeat(20)
  const token = '0x' + '34'.repeat(20)
  const merchant = 'return-' + randomUUID()
  const other = 'return-' + randomUUID()
  const apiKey = randomUUID()
  const config = {
    widgetOrigin:'https://widget.invalid',
    chains:[{chainId:97,version:1,permit2:buyer,relayer:buyer,tokens:[{address:token,symbol:'TEST',decimals:18}]}],
    services:[{id:merchant,name:'Fixture',apiKey,methods:[{chainId:97,token}]},
      {id:other,name:'Other',apiKey:randomUUID(),methods:[]}],
  }
  await seedConfig(sql,config)
  const box=envelope('1'.repeat(64))
  const app = await buildGateway({sql,config,sessionKey:randomUUID(),box})
  const rotated = await buildGateway({sql,config,sessionKey:randomUUID(),box})
  t.after(() => app.close())
  t.after(() => rotated.close())
  const payment = randomUUID()
  await sql`insert into payments (id,integration_id,order_id,description,chain_id,profile_version,token_address,amount,recipient,expires_at)
    values (${payment},${merchant},${payment},'Fixture',97,1,${token},10,${buyer},now()+interval '1 hour')`
  await sql`insert into integration_return_origins values (${merchant},'https://merchant.invalid'),(${other},'https://other.invalid')`
  const create = (returnUrl, key = randomUUID(), gateway = app, id=payment) => gateway.inject({
    method:'POST', url:'/v1/payments/' + id + '/checkout-sessions',
    headers:{authorization:'Bearer ' + apiKey,'idempotency-key':key},
    payload:returnUrl ? {return_url:returnUrl} : {},
  })
  assert.equal((await create('https://other.invalid/order')).statusCode,422)
  assert.equal((await create('https://merchant.invalid.evil.invalid/order')).statusCode,422)
  assert.equal((await create('https://user@merchant.invalid/order')).statusCode,400)
  assert.equal((await create('http://merchant.invalid/order')).statusCode,400)
  const destination = 'https://merchant.invalid/order?source=widget'
  const key = randomUUID()
  const accepted = await create(destination,key)
  assert.equal(accepted.statusCode,201,accepted.body)
  const rotatedReplay=await create(destination,key,rotated)
  assert.equal(rotatedReplay.statusCode,200)
  assert.equal(rotatedReplay.json().checkout_url,accepted.json().checkout_url)
  const upperReplay=await create(destination,key,app,payment.toUpperCase())
  assert.equal(upperReplay.statusCode,200,upperReplay.body)
  assert.equal(upperReplay.json().checkout_url,accepted.json().checkout_url)
  assert.equal((await create('https://merchant.invalid/another',key)).statusCode,409)
  const withoutUrl = await create()
  assert.equal(withoutUrl.statusCode,201)
  async function read(response,gateway=app) {
    const session = response.json()
    const accessToken = new URL(session.checkout_url).hash.slice(1)
    const result = await gateway.inject({url:'/v1/checkout-sessions/' + session.checkout_session_id,
      headers:{authorization:'Bearer ' + accessToken}})
    assert.equal(result.statusCode,200,result.body)
    return result.json()
  }
  const checkout=await read(accepted)
  assert.equal(checkout.return_url,undefined)
  for(const field of ['payer_address','order_id','created_at','confirmed_at'])assert.ok(!(field in checkout))
  const retiredMerchant=await buildGateway({sql,box,config:{...config,services:[config.services[1]]},sessionKey:randomUUID()})
  t.after(()=>retiredMerchant.close())
  await sql`update payments set expires_at=now() where id=${payment}`
  const expiredView=await read(accepted,retiredMerchant)
  assert.equal(expiredView.status,'expired')
  assert.equal(expiredView.merchant_name,null)
  await sql`update payments set status='confirmed' where id=${payment}`
  assert.equal((await read(accepted)).return_url,destination)
  assert.equal((await read(accepted,rotated)).return_url,destination)
  assert.equal((await read(withoutUrl)).return_url,undefined)
  await sql`delete from integration_return_origins where integration_id=${merchant}`
  assert.equal((await read(accepted)).return_url,undefined)
  await sql`update checkout_sessions set expires_at=now()-interval '1 second',session_token_box=null
    where id=${accepted.json().checkout_session_id}`
  for(const gateway of [app,rotated]) {
    const stale=await create(destination,key,gateway)
    assert.equal(stale.statusCode,409)
    assert.equal(stale.json().code,'checkout_session_expired')
  }

})
