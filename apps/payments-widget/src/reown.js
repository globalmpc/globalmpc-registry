import { createAppKit } from '@reown/appkit'
import { EthersAdapter } from '@reown/appkit-adapter-ethers'
import { bsc, bscTestnet } from '@reown/appkit/networks'

const availableNetworks = [bsc,bscTestnet]
let appKit
export function reownWallet({ projectId, chainId, onWallet }) {
  const expected=availableNetworks.find(network=>network.id===chainId)
  if(!expected)throw Error('network_missing')
  if(!appKit) {
    appKit=createAppKit({
      adapters:[new EthersAdapter()],
      networks:availableNetworks,
      defaultNetwork:expected,
      projectId,
      themeMode:'dark',
      metadata:{
        name:'MPC Payments',
        description:'Pay or refund an MPC payment.',
        url:location.origin,
        icons:[location.origin+'/mpc-mark.svg'],
      },
      features:{analytics:false,email:false,socials:false,swaps:false,onramp:false},
    })
  }
  const notify=()=>{
    const {address,isConnected}=appKit.getAccount('eip155')
    onWallet(appKit.getWalletProvider(),isConnected?address:undefined)
  }
  const unsubscribeProviders=appKit.subscribeProviders(notify)
  const unsubscribeAccount=appKit.subscribeAccount(notify,'eip155')
  notify()
  return {
    open:()=>appKit.open({view:appKit.getAccount('eip155').isConnected?'Account':'Connect'}),
    switchNetwork:()=>appKit.switchNetwork(expected,{throwOnFailure:true}),
    dispose(){unsubscribeProviders();unsubscribeAccount()},
  }
}
