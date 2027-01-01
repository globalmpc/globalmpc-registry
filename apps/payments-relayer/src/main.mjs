import { createServer } from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'
import { db, envelope, loadConfig } from '@mpc/payments-core/config'
import { requestSignature, requireDevelopmentSigners } from '@mpc/payments-core/signer'
import { openSigningContext } from './signing-context.mjs'
import { buildRelayer } from './worker.mjs'

const sql=db()
const config=loadConfig()
const box=envelope()
const signing=process.env.PAYMENTS_SIGNER_PRIVATE_KEY?openSigningContext(config):null
if(!signing)requireDevelopmentSigners(config)
const worker=buildRelayer({sql,config,box},signing?{
  sign:(_context,profile,input)=>requestSignature({...signing,box},profile,input),
}:undefined)
const chainIds=[...new Set(config.chains.map(profile=>profile.chainId))]
let stopping=false
for(const signal of ['SIGINT','SIGTERM']) process.on(signal,()=>{stopping=true})
const loopStatus=new Map()
async function runLoop(run,delay,stage) {
  loopStatus.set(stage,Date.now())
  const progress=()=>loopStatus.set(stage,Date.now())
  while(!stopping) {
    try {
      await run(progress)
      progress()
    } catch { console.error(JSON.stringify({stage})) }
    if(!stopping)await sleep(delay)
  }
}
const health=createServer((req,res)=>{
  const healthy=req.url==='/health' && loopStatus.size===1+4*chainIds.length && [...loopStatus.values()].every(last=>Date.now()-last<180_000)
  res.writeHead(healthy?200:503).end()
})
health.listen(4409,'127.0.0.1')
await Promise.all([
  ...chainIds.flatMap(chainId=>[
    runLoop(progress=>worker.processPaymentQueue(chainId,false,progress),2000,'relayer_payments_'+chainId),
    runLoop(progress=>worker.processPaymentQueue(chainId,true,progress),4000,'relayer_payment_reconciliation_'+chainId),
    runLoop(progress=>worker.processRefundQueue(chainId,progress),2000,'relayer_refunds_'+chainId),
    runLoop(()=>worker.processChainChecks(chainId),500,'relayer_checkout_'+chainId),
  ]),
  runLoop(worker.publishEvents,5000,'relayer_webhook_delivery_failed'),
])
health.close()
await Promise.all([sql.end(),signing?.sql.end()])
