# BSC mainnet contract readiness

The BSC mainnet deployment is pending. The product contract for the current design is the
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

Configure and verify chain 56 in the API, worker and CRE workflow before enabling delivery.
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
