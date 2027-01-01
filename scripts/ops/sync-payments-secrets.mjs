import { spawnSync } from 'node:child_process'
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig, envelope, findChain, findToken, integrationCredentials } from '../../packages/payments-core/src/config.mjs'
import { checkDeploymentTokens, signerAccount } from '../../packages/payments-core/src/signer.mjs'

function required(name) {
  const value = process.env[name]
  if (!value) throw Error('Missing ' + name)
  return value
}

function readConfig(name) {
  const raw = required(name)
  try {
    return { raw, parsed: loadConfig(raw) }
  } catch {
    throw Error('Invalid ' + name)
  }
}

function sharedConfiguration(config) {
  const { widgetOrigin, gatewayOrigin, chains, services } = config
  const sort = values => values.map(value => JSON.stringify(value)).sort()
  return JSON.stringify({
    widgetOrigin,
    gatewayOrigin,
    chains: sort(chains.map(({ chainId, version, permit2, relayer, tokens }) =>
      ({ chainId, version, permit2, relayer, tokens: sort(tokens) }))),
    activeProfiles: sort([...new Set(chains.map(chain=>chain.chainId))].map(id=>[id,findChain(config,id).version])),
    methods: sort(services.map(({ id, methods }) => ({ id, methods: sort(methods) }))),
  })
}

function aws(args) {
  // The AWS subprocess only needs deployment credentials and context. Pass the payload as a private file reference.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PAYMENTS_')))
  const result = spawnSync('aws', args, { env, encoding: 'utf8', timeout: 60_000 })
  if (result.status !== 0) throw Error('AWS command failed: ' + args.slice(0, 2).join(' '))
  return result.stdout
}

async function sync(stack) {
  if (!/^GlobalmpcRegistryPaymentsDb(Develop|Production)$/.test(stack ?? '')) throw Error('Invalid Payments database stack')
  const DATABASE_URL = required('PAYMENTS_DATABASE_URL')
  let dsn
  try {
    dsn = new URL(DATABASE_URL)
  } catch {
    throw Error('Invalid PAYMENTS_DATABASE_URL')
  }
  if (!['postgres:', 'postgresql:'].includes(dsn.protocol) ||
      dsn.hostname !== required('PAYMENTS_DB_HOST') || (dsn.port || '5432') !== '5432' ||
      dsn.pathname !== '/mpc_payments' || dsn.username !== 'mpc_payments_runtime' ||
      decodeURIComponent(dsn.password).length < 32 || !['require','verify-ca','verify-full'].includes(dsn.searchParams.get('sslmode')) ||
      [...dsn.searchParams.keys()].length !== 1 || dsn.hash) {
    throw Error('PAYMENTS_DATABASE_URL must target the Payments database on the Registry writer with a password of at least 32 characters')
  }
  const PAYMENTS_ENCRYPTION_KEY = required('PAYMENTS_ENCRYPTION_KEY')
  envelope(PAYMENTS_ENCRYPTION_KEY)
  const PAYMENTS_SESSION_KEY = required('PAYMENTS_SESSION_KEY')
  if (PAYMENTS_SESSION_KEY.length < 32) throw Error('PAYMENTS_SESSION_KEY must be at least 32 characters')
  const PAYMENTS_SIGNER_PRIVATE_KEY = required('PAYMENTS_SIGNER_PRIVATE_KEY')
  const gateway = readConfig('PAYMENTS_GATEWAY_CONFIG_JSON')
  const relayer = readConfig('PAYMENTS_RELAYER_CONFIG_JSON')
  const target = stack.endsWith('Production') ? 'production' : 'develop'
  const widgetOrigin = target==='production'?'https://widget.globalmpc.tech':'https://dev-widget.globalmpc.tech'
  const gatewayOrigin = 'http://gateway.payments-'+target+'.internal:4407'
  if (required('PAYMENTS_PUBLIC_GATEWAY') !== widgetOrigin ||
      gateway.parsed.widgetOrigin !== widgetOrigin || gateway.parsed.gatewayOrigin !== gatewayOrigin) {
    throw Error('Invalid Payments origins for the selected deployment target')
  }
  const allowedChain = target==='production'?56:97
  if (gateway.parsed.chains.some(chain=>chain.chainId!==allowedChain) ||
      gateway.parsed.services.some(service=>service.methods.some(method=>method.chainId!==allowedChain ||
        !findToken(findChain(gateway.parsed,method.chainId),method.token)))) {
    throw Error('Invalid Payments chain or token methods for the selected deployment target')
  }
  if (sharedConfiguration(gateway.parsed) !== sharedConfiguration(relayer.parsed)) {
    throw Error('Invalid shared Payments configuration between Gateway and Relayer')
  }
  const integrations=[...gateway.parsed.services,...relayer.parsed.services]
  const serviceKeys=new Set(integrations.flatMap(service=>integrationCredentials(service).map(credential=>credential.apiKey)))
  if(integrations.some(service=>serviceKeys.has(service.webhookSecret))) {
    throw Error('Invalid Payments credential reuse between the Gateway and Relayer')
  }
  signerAccount(gateway.parsed, PAYMENTS_SIGNER_PRIVATE_KEY)
  signerAccount(relayer.parsed, PAYMENTS_SIGNER_PRIVATE_KEY)

  try {
    await checkDeploymentTokens(relayer.parsed)
  } catch {
    throw Error('Invalid Payments deployment token configuration or unavailable finalized RPC')
  }

  const destinationsByOutput = {
    RuntimeSecretArn: { versionVariable: 'PAYMENTS_RUNTIME_SECRET_VERSION', payload: { DATABASE_URL } },
    EncryptionSecretArn: { versionVariable: 'PAYMENTS_ENCRYPTION_SECRET_VERSION', payload: { PAYMENTS_ENCRYPTION_KEY } },
    GatewaySecretArn: { versionVariable: 'PAYMENTS_GATEWAY_SECRET_VERSION', payload: { PAYMENTS_CONFIG_JSON: gateway.raw, PAYMENTS_SESSION_KEY } },
    RelayerSecretArn: { versionVariable: 'PAYMENTS_RELAYER_SECRET_VERSION', payload: { PAYMENTS_CONFIG_JSON: relayer.raw } },
    SignerSecretArn: { versionVariable: 'PAYMENTS_SIGNER_SECRET_VERSION', payload: { PAYMENTS_SIGNER_PRIVATE_KEY } },
  }
  const outputs = JSON.parse(aws(['cloudformation','describe-stacks','--stack-name',stack,'--query','Stacks[0].Outputs','--output','json']))
  const namespace = 'arn:aws:secretsmanager:' + required('DEPLOY_REGION') + ':' + required('DEPLOY_ACCOUNT') + ':secret:'
  const destinations = Object.entries(destinationsByOutput).map(([output, destination]) => {
    const arn = outputs.find(row => row.OutputKey === output)?.OutputValue
    if (!arn?.startsWith(namespace)) throw Error('Missing or invalid output ' + output)
    return { arn, ...destination }
  })
  if (new Set(destinations.map(({arn}) => arn)).size !== destinations.length) throw Error('Payments secret destinations must be distinct')
  const githubEnv = required('GITHUB_ENV')
  const directory = mkdtempSync(join(tmpdir(), 'registry-payments-secrets-'))
  const filename = join(directory, 'payload.json')
  try {
    const versions = destinations.map(({arn,payload,versionVariable}) => {
      writeFileSync(filename, JSON.stringify(payload), {mode: 0o600})
      const version = aws([
        'secretsmanager','put-secret-value','--secret-id',arn,'--secret-string','file://' + filename,
        '--query','VersionId','--output','text',
      ]).trim()
      if (!/^[a-z0-9-]{32,64}$/i.test(version)) throw Error('Invalid Payments secret version')
      return versionVariable + '=' + version
    })
    appendFileSync(githubEnv, versions.join('\n') + '\n')
  } finally {
    rmSync(directory, {recursive: true, force: true})
  }
  console.log('Synced Payments deployment secrets')
}

try {
  await sync(process.argv[2])
} catch (error) {
  // Parser and SDK errors can contain input values. Only print errors created by this script or validated helpers.
  const safe = /^(Missing |Invalid |PAYMENTS_DATABASE_URL must |PAYMENTS_SESSION_KEY must |PAYMENTS_ENCRYPTION_KEY must |AWS command failed: |Payments secret destinations |invalid_signer_key$|signer_address_mismatch$)/
  console.error(safe.test(error.message) ? error.message : 'Could not sync Payments deployment secrets')
  process.exitCode = 1
}
