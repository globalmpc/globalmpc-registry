export function findChain(config,id,version) {
  const candidates=config.chains.filter(chain=>chain.chainId===Number(id))
  if(version!=null)return candidates.find(chain=>chain.version===version)
  return candidates.find(chain=>chain.active===true)??candidates.filter(chain=>chain.active!==false).reduce((latest,chain)=>!latest||chain.version>latest.version?chain:latest,undefined)
}

export function profileError(chains) {
  const versions=new Set(), active=new Set()
  for(const chain of chains) {
    const key=chain.chainId+':'+chain.version
    if(versions.has(key))return 'Duplicate Payments chain profile version'
    versions.add(key)
    if(chain.active===true) {
      if(active.has(chain.chainId))return 'Duplicate active Payments chain profile'
      active.add(chain.chainId)
    }
  }
  const eligible=new Set(chains.filter(chain=>chain.active!==false).map(chain=>chain.chainId))
  if(chains.some(chain=>!eligible.has(chain.chainId)))return 'Missing active Payments chain profile'
}
