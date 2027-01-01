import { profileError } from '../../../packages/payments-core/src/chain-profiles.mjs'
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

if(!process.env.PAYMENTS_PUBLIC_GATEWAY)throw Error('PAYMENTS_PUBLIC_GATEWAY is required')
const publicGateway=new URL(process.env.PAYMENTS_PUBLIC_GATEWAY)
const localHttp=publicGateway.protocol==='http:'&&['127.0.0.1','localhost'].includes(publicGateway.hostname)
if((publicGateway.protocol!=='https:'&&!localHttp)||publicGateway.username||publicGateway.password||
  publicGateway.pathname!=='/'||publicGateway.search||publicGateway.hash) {
  throw Error('PAYMENTS_PUBLIC_GATEWAY must be an HTTPS origin or a local HTTP origin')
}
const gateway=publicGateway.origin
const projectId=process.env.PAYMENTS_REOWN_PROJECT_ID??''
if(projectId&&!/^[0-9a-f]{32}$/i.test(projectId))throw Error('PAYMENTS_REOWN_PROJECT_ID must be a Reown project ID')

let chainConfig
try {
  const file=process.env.PAYMENTS_CONFIG_FILE
  const input=process.env.PAYMENTS_WIDGET_CHAIN_CONFIG??process.env.PAYMENTS_GATEWAY_CONFIG_JSON??
    (file?await readFile(file,'utf8'):null)
  chainConfig=input?JSON.parse(input):{chains:[]}
} catch {
  throw Error('Invalid checkout chain configuration JSON')
}
if(!Array.isArray(chainConfig?.chains))throw Error('Invalid public checkout chain configuration')
const profiles=chainConfig.chains.map(({chainId,version,active,permit2,relayer,tokens})=>{
  if((active!==undefined&&typeof active!=='boolean')||!Number.isSafeInteger(chainId)||chainId<1||!Number.isSafeInteger(version)||version<1||version>2147483647||!Array.isArray(tokens)||
    ![permit2,relayer,...tokens.map(token=>token?.address)].every(address=>/^0x[0-9a-f]{40}$/i.test(address))) {
    throw Error('Invalid public checkout chain configuration')
  }
  const publicTokens=tokens.map(({address,symbol,decimals})=>{
    if(typeof symbol!=='string'||symbol.length>20||!Number.isInteger(decimals)||decimals<0||decimals>36) {
      throw Error('Invalid public token metadata')
    }
    return {address:address.toLowerCase(),symbol,decimals}
  })
  return {chainId,version,active,permit2:permit2.toLowerCase(),relayer:relayer.toLowerCase(),tokens:publicTokens}
})
const error=profileError(profiles)
if(error)throw Error(error)
if(!profiles.length)throw Error('Missing public checkout chain configuration')

const output=process.env.PAYMENTS_WIDGET_OUTPUT_DIR
  ?pathToFileURL(resolve(process.env.PAYMENTS_WIDGET_OUTPUT_DIR)+sep)
  :new URL('../dist/',import.meta.url)
const site=new URL('site/',output)
await mkdir(new URL('fonts/',site),{recursive:true})
const assets=[
  ['app.js',new URL('widget.js',import.meta.url)],
  ['refund-challenge.js',new URL('../../../packages/payments-core/src/refund-challenge.mjs',import.meta.url)],
  ['permit-message.js',new URL('../../../packages/payments-core/src/permit-message.mjs',import.meta.url)],
  ['widget.css',new URL('widget.css',import.meta.url)],
  ['mpc-tokens.css',new URL('../../../design-system/dist/tokens.css',import.meta.url)],
  ['mpc-mark.svg',new URL('../../web/public/brand/mpc-mark-on-dark.svg',import.meta.url)],
]
for(const [family,weights] of [['inter',[400,500]],['space-grotesk',[500,600]],['jetbrains-mono',[400]]]) {
  for(const weight of weights) {
    const filename=family+'-latin-'+weight+'-normal.woff2'
    assets.push(['fonts/'+filename,new URL(import.meta.resolve('@fontsource/'+family+'/files/'+filename))])
  }
}
for(const [path,source] of assets)await copyFile(source,new URL(path,site))
await writeFile(new URL('checkout-profiles.js',site),'export default '+JSON.stringify(profiles)+'\n')

const walletBundle=new URL('wallet-connect.js',site)
if(projectId) {
  await build({
    entryPoints:[fileURLToPath(new URL('reown.js',import.meta.url))],
    bundle:true,format:'esm',platform:'browser',minify:true,
    outfile:fileURLToPath(walletBundle),
    define:{'process.env.NODE_ENV':'"production"'},
  })
} else {
  await rm(walletBundle,{force:true})
}

const html=await readFile(new URL('widget.html',import.meta.url),'utf8')
await writeFile(new URL('index.html',site),html.replace('GATEWAY_ORIGIN',gateway).replace('REOWN_PROJECT_ID',projectId))

const reownEndpoints='https://*.reown.com https://*.walletconnect.com https://*.walletconnect.org https://api.web3modal.org https://*.bnbchain.org https://*.binance.org https://*.publicnode.com'
const style=projectId?"'self' 'unsafe-inline'":"'self'"
const images=projectId?"'self' data: blob: "+reownEndpoints:"'self'"
const fonts=projectId?"'self' https://fonts.reown.com":"'self'"
const connect=projectId?gateway+' '+reownEndpoints+' wss://*.walletconnect.com wss://*.walletconnect.org wss://*.reown.com':gateway
const headers={
  'Content-Security-Policy':`default-src 'none'; style-src ${style}; script-src 'self'; img-src ${images}; font-src ${fonts}; connect-src ${connect}; frame-ancestors 'none'; base-uri 'none'`,
  'Referrer-Policy':'no-referrer',
  'X-Content-Type-Options':'nosniff',
  'Cache-Control':'no-store',
}
const headerEntries=Object.entries(headers)
await writeFile(new URL('_headers',site),'/*\n'+headerEntries.map(([name,value])=>'  '+name+': '+value).join('\n')+'\n')
await writeFile(new URL('_redirects',site),'/checkout/* /index.html 200\n/refund/* /index.html 200\n')
await writeFile(new URL('nginx.conf',output),`server {
    listen 8080;
    server_name _;
    root /usr/share/nginx/html;
    ${headerEntries.map(([name,value])=>`add_header ${name} "${value}" always;`).join('\n    ')}
    location ~ ^/(checkout|refund)/[^/]+/?$ { try_files /index.html =404; }
    location = /health { default_type application/json; return 200 '{"ok":true}'; }
    location ~ /_(headers|redirects)$ { return 404; }
    location / { try_files $uri =404; }
}
`)
