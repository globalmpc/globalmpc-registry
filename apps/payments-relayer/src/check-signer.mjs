import { loadConfig } from '@mpc/payments-core/config'
import { checkSignerReadiness } from '@mpc/payments-core/signer'
import { openSigningContext } from './signing-context.mjs'

let signing
try {
  signing=openSigningContext(loadConfig())
  await checkSignerReadiness(signing)
  console.info('Payments signer readiness check passed')
} catch {
  console.error('Payments signer readiness check failed')
  process.exitCode=1
} finally {
  await signing?.sql.end()
}
