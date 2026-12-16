# Registry contracts

New deployments use a single `RegistryStatusReceiver` UUPS proxy for observations and batch commitments.
The [upgrade design](../docs/operations/contract-upgrade-design.md) defines the trust boundaries.
The [mainnet readiness notes](../docs/operations/mainnet-contract.md) cover release prerequisites. Configure clients with the proxy address.

## Current BSC Testnet Receiver

| Field | Value |
| --- | --- |
| Chain | BSC Testnet (97) |
| Receiver proxy | [`0x196775748613982cad018053fD7c73cc421a6911`](https://testnet.bscscan.com/address/0x196775748613982cad018053fD7c73cc421a6911) |
| Current implementation | [`0xf214B75289009765Dab9BB193Bb4Ad6237a67753`](https://testnet.bscscan.com/address/0xf214B75289009765Dab9BB193Bb4Ad6237a67753) |
| Implementation deployment | [BSC Testnet transaction](https://testnet.bscscan.com/tx/0x0032ac46bf18f6ca9fd01c904cf69f33a47db09532ce9a7edaab9df21889da82) |
| Upgrade | [BSC Testnet upgrade transaction](https://testnet.bscscan.com/tx/0x3bb5c953ce34f5106c5d06d2af8a58b22538de5002d92cdcf961d0f78decbe91) |
| Batch workflow | `registry-batches-auth-dev` |
| Workflow epoch | `4` as of the [workflow binding transaction](https://testnet.bscscan.com/tx/0x8b8bfccff1fc65cae1d2d2d52a50e7585ddb878244af89ed14e11c2bfb39236f) |

The 14 December 2026 UUPS upgrade preserved the proxy, governance addresses, Forwarder,
workflow binding, epoch and 3,600-second TTL. The [deployment record](../docs/operations/cre-receiver-deployment.json)
contains the source commit, finalized block and runtime hashes. The existing HTTP batch
workflow keeps its payload format. A live CRE execution after this upgrade remains unverified.

Use the four-field `getBatch` reader in the anchor worker. Readers expecting six fields
cannot decode this implementation. For scheduled status reports, deploy the ordered
API and workflow together and follow the [rotation procedure](../docs/operations/contract-upgrade-design.md).

This deployment uses the single-account testnet mode. Read `workflowEpoch()` from the proxy
before deploying or rotating a workflow.

## Local Anchor worker

The released browser workflow still calls `DeployRegistryAnchor.s.sol`. That script deploys
an Anvil-only fixture with the `submitRoot` ABI required by the browser workflow. The public Receiver deploy script uses `RegistryStatusReceiver`.
On public chains, batch commitments are accepted only through the authenticated CRE report path.

## CRE Receiver

Point the CRE workflow at the Receiver proxy for the epoch-aware protocol.

For BSC mainnet (56) and BSC Testnet (97), configure the ignored deployment environment with a funded
`ANCHOR_DEPLOYER_KEY`, one shared Safe address or three distinct Safe addresses in `CRE_WORKFLOW_ADMIN`, `CRE_PAUSER` and
`CRE_UPGRADER`, with approved signer thresholds and module settings. Verify the Safe addresses and configuration
before deployment and every role transfer. Provide the approved runtime hashes through
`REGISTRY_SAFE_PROXY_CODE_HASH` and `REGISTRY_SAFE_IMPLEMENTATION_CODE_HASH`. Before broadcasting,
the script checks the Safe proxy and singleton hashes, requires a threshold of at least two,
and requires all modules to be disabled. It then atomically initializes the proxy. A transaction Guard or execution delay can be configured on the Safe.
Until upgrades are locked, the Safe can change the implementation when its own approval policy allows it.

For each role prefix (`CRE_WORKFLOW_ADMIN`, `CRE_UPGRADER`, and `CRE_PAUSER`), set
`<prefix>_OWNERS` to the release-approved comma-separated owner addresses and
`<prefix>_THRESHOLD` to the exact approved quorum. Owner order is immaterial.
For the single-nominee check below, supply the nominee's approved policy in
`REGISTRY_SAFE_OWNERS` and `REGISTRY_SAFE_THRESHOLD`. Take these values from the
release approval independently of the RPC response.

Before nominating or accepting a Safe role, run the same checks used by the deploy script
against the nominee on the target chain. Set the two approved code hashes above and use the
chain's RPC. Set `EXPECTED_CHAIN_ID` from the release target, such as 97 for BSC Testnet or 56
for BSC mainnet. The read-only check aborts if the RPC chain differs and requires no deployer key.

```sh
forge script --root contracts contracts/script/DeployRegistryStatusReceiver.s.sol:DeployRegistryStatusReceiver \
  --rpc-url "$RPC_URL" --sig "verifyRoleSafe(uint256,address)" "$EXPECTED_CHAIN_ID" "$SAFE_ADDRESS"
```

For each proposed Safe, confirm the chain and address, verify the approved Safe deployment and
singleton, then compare its owners and threshold with the release approval. Confirm the module list
is empty. These reads can be checked with the same
RPC used for deployment.

```sh
cast code "$SAFE_ADDRESS" --rpc-url "$RPC_URL"
cast call "$SAFE_ADDRESS" "masterCopy()(address)" --rpc-url "$RPC_URL"
cast call "$SAFE_ADDRESS" "getOwners()(address[])" --rpc-url "$RPC_URL"
cast call "$SAFE_ADDRESS" "getThreshold()(uint256)" --rpc-url "$RPC_URL"
cast call "$SAFE_ADDRESS" "getModulesPaginated(address,uint256)(address[],address)" \
  0x0000000000000000000000000000000000000001 1 --rpc-url "$RPC_URL"
```

For an empty module list, the final read returns an empty array and the sentinel address
`0x0000000000000000000000000000000000000001`. Both scripted checks require this result.


For a BSC Testnet happy-path rehearsal, set `CRE_TESTNET_EOA=true` and give
`CRE_WORKFLOW_ADMIN` a funded, non-demo test account. This explicitly selects a single account for
workflow administration, upgrades, and emergency pause. The official Forwarder and report
authentication are still required. Omit this flag for Safe rehearsals.

The script also supports local Anvil (31337), where the workflow admin initially holds all
Receiver authorities. On a local chain use `CRE_FORWARDER` to name a deployed test forwarder.

Optional inputs are `CRE_WORKFLOW_ID`, `CRE_WORKFLOW_OWNER` and `CRE_MAX_REPORT_TTL` (default 3600
seconds). Omit both workflow fields before registration to start with report acceptance closed.

```sh
forge test --root contracts
forge script --root contracts contracts/script/DeployRegistryStatusReceiver.s.sol:DeployRegistryStatusReceiver \
  --rpc-url "$BSC_TESTNET_RPC_URL" --chain-id 97 --broadcast --slow
```

For BSC mainnet, confirm that `cast chain-id --rpc-url "$BSC_RPC_URL"` returns `56`.
Check the production address for `binance_smart_chain-mainnet` with
`cre workflow supported-chains --output json`. Use its `address` field when
verifying the mainnet pin. Leave `CRE_FORWARDER` unset to use the chain-specific
default. With the approved Safe settings loaded, simulate from the repository root:

```sh
CRE_BSC_MAINNET=true CRE_TESTNET_EOA=false forge script --root contracts \
  contracts/script/DeployRegistryStatusReceiver.s.sol:DeployRegistryStatusReceiver --rpc-url "$BSC_RPC_URL"
```

After release approval, broadcast the same deployment:

```sh
CRE_BSC_MAINNET=true CRE_TESTNET_EOA=false forge script --root contracts \
  contracts/script/DeployRegistryStatusReceiver.s.sol:DeployRegistryStatusReceiver --rpc-url "$BSC_RPC_URL" --broadcast --slow
```

Bind the registered ID and owner via `configureWorkflow(bytes32,address)` from the workflow
administrator address. Only the first binding can be made while live. For subsequent
changes the emergency pauser calls `pause()`, the administrator calls `configureWorkflow`,
and the upgrade authority verifies the binding and calls `unpause(uint64 reviewedEpoch)`
with the reviewed paused epoch. Before any Safe signature, read the paused flag, workflow ID,
owner and epoch from the same finalized block on the target proxy. Record the chain, proxy,
block number and hash with the proposal. If finality cannot be verified, defer signing. Update Safe transaction
templates before upgrading. A later reconfiguration requires a new approval. Each call advances
the epoch. A shared Safe provides no independent quorum or execution delay by itself.

Set the CRE configuration's `workflowEpoch` to the value returned by
`workflowEpoch()` on the proxy. Repeat after workflow rotation or emergency pause and resume.
The payload signs that epoch together with the configured chain and proxy. Old observations
remain readable until replaced and their events remain historical. Use `isObservationFresh`
or `isCurrent` to determine whether an observation still applies.

The API and workflow require every report to be fresh before signing. On delivery,
the Receiver rejects `CURRENT` observations and batches at or after `validUntil`.
For other statuses it accepts an otherwise valid report only while its age is
strictly below `maxReportTTL`. A delayed revocation can therefore clear a longer-lived
`CURRENT` observation. The Receiver retains the signed deadline. A late observation
advances ordering but both freshness getters return false.

Each record starts at version 1. A report may refresh the same version with its original
hash or advance by one. Revocation is terminal within that version, even across epochs.
A new publication is required for recovery. Batch commitments remain write-once.

Fresh proxies emit `UpgradeAuthorityTransferred` from the zero address and
`EmergencyPauserChanged` during initialization. An upgrade does not replay these
events. Read the role getters to establish the baseline for existing proxies.
Calling `unpause(uint64)` as the upgrade authority while active reverts with
`ReceiverNotPaused()`.

The emergency pauser can pause immediately. The upgrade authority can resume writes, perform
a compatible UUPS upgrade, or irreversibly call `lockUpgrades()`. In a Safe deployment,
those addresses belong to the assigned Safes. To rotate the pauser, the upgrade authority
nominates a successor with `nominateEmergencyPauser(address)` and the successor calls
`acceptEmergencyPauser()`. The incumbent can pause until acceptance. A zero-address nomination
cancels the pending transfer. Locking upgrades leaves workflow administration and recovery available.
Before locking, verify a successful real DON delivery and a pause, resume, and workflow rotation
on BSC Testnet. Recheck storage, permissions, and delivery after any approved upgrade.
