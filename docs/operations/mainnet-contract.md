# BSC mainnet contract readiness

The BSC mainnet [deployment record](cre-receiver-mainnet.json) identifies the
upgradeable `RegistryStatusReceiver`, which stores Registry observations and batch commitments
at one proxy address. The separate Anchor and status-only proxy deployments are historical.

## Receiver deployment

| Target | Operator configuration | Pre-broadcast decision |
|---|---|---|
| BSC mainnet (56) | Set `CRE_BSC_MAINNET=true` for this invocation and keep `CRE_TESTNET_EOA=false`. Supply the approved Safe policy for each role. | Verify the production Forwarder has code at the pinned address and validate all three roles, including a shared Safe. |
| BSC Testnet (97) or Anvil (31337) | Leave the mainnet flag unset or false. | Use the existing deployment policy for that network. |
| Other network or mismatched mainnet flag | Any role configuration | Stop before broadcasting. |

Chainlink CRE lists `binance_smart_chain-mainnet` with production Forwarder
`0x76c9cf548b4179F8901cda1f8623568b58215E62`. Confirm the production address for the tenant
with `cre workflow supported-chains --output json` and compare it with the pinned address
before release. See the [Chainlink Forwarder Directory](https://docs.chain.link/cre/guides/workflow/using-evm-client/forwarder-directory)
and the [Safe configuration instructions](../../contracts/README.md#cre-receiver).

From `contracts/`, rehearse with
`CRE_BSC_MAINNET=true forge script script/DeployRegistryStatusReceiver.s.sol --rpc-url bsc`.
This command simulates deployment. Publishing requires a separate operator broadcast.
A Receiver initialized with an empty workflow identity rejects reports until its owner configures the workflow.

## CRE delivery readiness

Keep `ANCHOR_SUBMISSIONS_ENABLED=false` on the API during setup. In CDK,
`CRE_BATCH_SUBMISSIONS_ENABLED` controls worker provisioning.
Use separate production credentials. Complete the staging rehearsal and review before broadcasting.

### Deployed configuration

The 18 December deployment reused the verified implementation. The operator reserved the deployer
nonce, derived the new proxy address and registered `registry-batches-mainnet` in the
[private registry](https://docs.chain.link/cre/guides/operations/deploying-to-private-registry).
The ERC-1967 proxy constructor called `initialize` with the registered workflow ID, workflow owner,
three Safe addresses, Forwarder and 3,600-second TTL. Two RPCs confirmed epoch 1 at finalized
block 140056532. No separate initial `configureWorkflow` call is needed.

CRE organization access controls workflow updates and suspension. Restrict deploy access and
monitor lifecycle changes separately from BSC Safe transactions. Use
`cre workflow get . --target production` in `packages/cre-workflow` to check the live identity.
For later changes follow the [rotation procedure](../../contracts/README.md#cre-receiver).
Do not redeploy the workflow just to enable the worker.

### Production activation

1. Check HTTPS reachability of the recorded batch lookup URL from outside the deployment network.
2. Configure both chain IDs as 56, the recorded proxy, RPC and matching HTTP trigger key in the
   [deployment settings](deployment.md#secret-injection). The key is the
   `CRE_TRIGGER_SIGNER_PRIVATE_KEY` deployment secret on mainnet as on testnet, and it is
   readable from the synthesized Workers template, so treat template and CDK asset-bucket access
   as key access. Only its public address belongs in CRE configuration.
3. Verify the active CRE ID and owner against the finalized Receiver and check the Safe policies.
   Enable submissions only after verification. Confirm an authorized batch through the Registry
   API, CRE, the proxy event, finality and public proof.

Exercise the confirmed-batch flow end to end in staging. Verify the public proof against the committed root and retain each historical
proof's chain and contract address. Have the independent security reviewer assess post-transfer changes to Safe owners, thresholds and modules,
including their effect on upgrades before the permanent lock. Obtain independent security review and exercise the staging
journey before broadcasting.

## Safe verification for mainnet

Any deployment path enabled for chain 56 must verify all three Safe role addresses before
broadcasting. Reuse the testnet deploy script's checks for one shared Safe or three distinct Safes, approved proxy and
singleton code hashes, a signer threshold of at least two, and an empty module list. The mainnet
path must reject the testnet EOA option, including when the three roles share a Safe. Exercise both acceptance of the approved
configuration and rejection of an EOA, a low threshold, and an enabled module in staging.

Before nominating a replacement, and again immediately before acceptance, use the
[Safe verification commands](../../contracts/README.md#cre-receiver) on the target chain. Record
the successful preflight output and the approved owners, threshold, and modules with the change. Cancel
the nomination if any value differs from the approval. After acceptance, confirm the assigned
address by reading `owner()`, `upgradeAuthority()`, or `emergencyPauser()` from the Receiver proxy.

Before rollout, subscribe to `WorkflowConfigured`, `ReportAcceptanceChanged`, `Upgraded` and
`UpgradesPermanentlyLocked` on the Receiver proxy. Check the workflow ID, owner, epoch,
pause state and implementation against the approved release at a finalized block.
Configure the deployment's monitoring to notify operators of Receiver ownership,
upgrade-authority and pauser changes and of owner, threshold, and module changes on the assigned
Safes. Verify alert delivery in staging. On an alert, compare the new role or Safe configuration
with the approved change and refresh the monitored addresses after an approved handoff.
The Receiver relies on the assigned Safe's policy after deployment and between these checks.

During rollout, the upgrade authority can change the implementation. Reviewed upgrades must
preserve batch commitments and observation storage. Test the permanent upgrade lock and
incident recovery before using the lock on a public deployment. Rehearse the successor Receiver
cutover in the upgrade design, including historical proofs and in-flight batches.

See the [contract upgrade design](contract-upgrade-design.md) and the
[Receiver deployment record](../../contracts/README.md).
