import { db, signerDatabaseUrl } from '@mpc/payments-core/config'
import { signerAccount } from '@mpc/payments-core/signer'

export function openSigningContext(config) {
  const account=signerAccount(config,process.env.PAYMENTS_SIGNER_PRIVATE_KEY)
  const sql=db(signerDatabaseUrl(process.env.DATABASE_URL,process.env.PAYMENTS_SIGNER_DATABASE_PASSWORD))
  return {sql,config,account}
}
