import { db, envelope, loadConfig, seedConfig } from '@mpc/payments-core/config'
import { buildGateway } from './server.mjs'

const sql=db()
const config=loadConfig()
await seedConfig(sql,config)
if(process.env.PAYMENTS_EDGE_HOST&&!process.env.PAYMENTS_EDGE_PROOF) throw Error('payments_edge_proof_missing')
const app=await buildGateway({sql,config,box:envelope(),sessionKey:process.env.PAYMENTS_SESSION_KEY,edgeHost:process.env.PAYMENTS_EDGE_HOST,edgeProof:process.env.PAYMENTS_EDGE_PROOF})
await app.listen({host:process.env.HOST??'127.0.0.1',port:Number(process.env.PAYMENTS_GATEWAY_PORT??4407)})
