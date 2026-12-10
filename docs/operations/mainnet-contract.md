# BSC mainnet contract readiness

The BSC mainnet deployment is pending. The product contract for the current design is the
upgradeable `RegistryStatusReceiver`, which stores Registry observations and batch commitments
at one proxy address. The separate Anchor and status-only proxy deployments are historical.

The deployment script currently accepts BSC Testnet and local Anvil. Before enabling mainnet,
validate the official Chainlink Forwarder on chain 56, configure the reviewed workflow and Safe
roles, and deliver confirmed batches using the batch report format. Enable chain 56 in the API
configuration, the anchor worker's CRE chain validation, and the CRE workflow's chain selector
after verifying the mainnet selector and exercising the end-to-end delivery path. Verify the public proof against the committed root and retain each historical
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

Before rollout, configure the deployment's monitoring to notify operators of Receiver ownership,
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
