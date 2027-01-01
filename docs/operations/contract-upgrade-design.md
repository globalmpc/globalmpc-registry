# Registry contract upgrade design

Fresh deployments use one RegistryStatusReceiver proxy for status and batch commitments. Existing
deployments remain historical. While upgrades are enabled,
the upgrade authority can replace commitment logic. A permanent upgrade lock removes that authority
after audit fixes and re-verification.

| Identity / case | Authority and time basis | Input scope | Result |
| --- | --- | --- | --- |
| Anchor batch ID | Proxy storage, first successful submission under the reviewed implementation | Batch ID, root, manifest hash, count, timestamp | Exact duplicates are idempotent. Storage preservation is required for every approved upgrade |
| Batch and report writes | Configured CRE workflow and emergency pause authority | Existing batches and observations under the same proxy | Pause blocks writes. Status and commitment reads remain available |
| Receiver workflow | Registered workflow identity and signed epoch | Forwarder, workflow identity, chain, proxy, epoch | Only first registration can occur while live. Rebinding requires pause. Each pause, binding and resume advances the epoch |
| Receiver record | Authorized Registry workflow, latest accepted report per epoch | Record ID, sequence, version, hash, observation and deadline | A fresh epoch resets sequence ordering only. Start at v1, then refresh the same version and hash or advance by one. Revocation is terminal for that version across epochs |
| Proxy implementation | Assigned upgrade authority during rollout | Reviewed code and compatible storage | One-way upgrade lock preserves ordinary operations |
| Safe deployment configuration | Deployment and role-transfer operators | Approved Safe addresses, signer thresholds and module configuration | Verify each Safe off-chain using the [deployment checklist](../../contracts/README.md#cre-receiver) |

| Initial role addresses | Deployment decision |
|---|---|
| One approved Safe for all three roles | Verify the live Safe against every role's approved signer policy. One quorum controls workflow configuration, pause, recovery and implementation upgrades until locked. |
| Three different approved Safes | Verify each role independently and initialize with role separation enabled. |
| Only two addresses | Reject before broadcasting. |

The Receiver authorizes the stored role addresses. Role separation applies when the current
initializer or status-only migration configures three distinct roles, or when a proxy already
stores the former Safe policy hash. An upgrade alone leaves the marker unset for older proxies
initialized without the Safe policy, even if their existing role addresses are distinct.
When the marker is enabled, the Receiver checks distinctness at nomination and acceptance.
Verify each replacement Safe off-chain before assigning it. Guard configuration and any delay
are managed by Safe governance. Before upgrades are locked, the upgrade Safe can change the
implementation when its own approval policy allows it.

### Upgrading a proxy with the former Safe policy

Upgrading a Receiver initialized with `initializeWithSafe` changes its governance guarantees.
The existing Safe-hash slot continues to enforce distinct role addresses. The new implementation
authorizes the assigned addresses and relies on each Safe's own policy for quorum, singleton, and
module settings. Before upgrading such a proxy, verify all three current role addresses against
the [Safe deployment checklist](../../contracts/README.md#cre-receiver), review or cancel pending
role transfers, and record operator approval of the change. Recheck those settings and roles at
the proxy after the upgrade. A role address can retain its identity while its signer or module
configuration changes.

## Receiver report and storage boundaries

| Identity | Authority | Frozen and live values | Input and priority |
| --- | --- | --- | --- |
| Batch ID | Configured CRE workflow | First accepted commitment is frozen across epochs | Exact duplicate is a no-op. A conflicting commitment reverts |
| Status record ID | Configured CRE workflow | Registry version and its content hash persist across epochs. Sequence is scoped to the epoch | Check identity, epoch and signed time bounds before version and hash continuity. Apply ordering inside the epoch |
| Report envelope | Configured CRE workflow | Status and batch writes are independent | Only the status and batch payload layouts are accepted |

### HTTP trigger for batch finalization

| Identity scope | Authority | Frozen and live values | Inputs and decision order |
|---|---|---|---|
| Batch ID within a tenant | Registry finalization transaction | Batch ID, root, manifest hash, count and schema version are fixed | Only finalized batches qualify for execution |
| CRE workflow and Receiver address | Authorized HTTP signer, on-chain Forwarder and workflow | The report fixes the chain and Receiver. The allowed workflow epoch can change | Validate caller, domain and epoch before accepting identical retries. Reject conflicts |
| On-chain batch and transaction | Receiver state and chain finality | Batch content is fixed. Inclusion and finality can change | After HTTP acceptance, verify the on-chain record and finality before confirming |

| Governance identity | Authority | Frozen and live values | Input and priority |
| --- | --- | --- | --- |
| Upgrade authority | Current authority nominates and the nominated address accepts | The upgrade lock is permanent. The authority remains live for pause recovery | Reject zero nominees. The incumbent can cancel a pending nomination |
| Workflow administrator | Current Safe owner nominates a successor and the successor accepts | Role addresses are distinct in separated mode | Verify the replacement Safe before nomination |
| Emergency pauser | Upgrade authority nominates and the nominee accepts | Incumbent can pause until acceptance | Zero nomination cancels the handoff. A change of upgrade authority cancels any outstanding pauser nomination |
| Historical status-only proxy | Existing owner | Preserve stored observations and advance the epoch during migration | Only an initialized Receiver with unset governance can migrate. Migration accepts three distinct roles or one shared address and enables separation for distinct roles |
| API delivery evidence | Receiver state at one RPC block | Delivery match and runtime freshness are independent | Preserve authenticated stored data and return unknown freshness if the optional freshness read fails |

| CRE worker identity | Authority | Stable and live state | Transition |
| --- | --- | --- | --- |
| Registry batch ID and commitment | Authorized project publication | Canonical batch fields are persisted by the Registry transaction | Reserve a bounded HTTP attempt before releasing the database lock |
| CRE trigger request | Dedicated HTTP signing key scoped to the deployed workflow | Chain, Receiver and workflow epoch come from deployment config | Reconcile the on-chain batch before each retry. HTTP acknowledgement records execution evidence without advancing the transaction state |
| Receiver batch and receipt | Pinned Receiver and BSC testnet RPC | Finality advances independently of gateway responses | Advance to submitted only from matching on-chain data, then use the receipt and finalized head to confirm |

| Review item | Authority | Signed or frozen values | Rejection priority |
| --- | --- | --- | --- |
| CRE batch lookup | Registry database and a bearer credential scoped to the batch, chain, and Receiver | Each reservation gets a new random credential. The worker stores its hash and waits at least the full 10-minute lookup window before retrying | Reject missing credentials, expired reservations, and ineligible batches before signing. Before escalating the last attempt, wait out the lookup window and the maximum signed report lifetime, then reconcile against the Receiver |
| Status delivery | Receiver block timestamp | Signed observation time and deadline | Accept CURRENT only before the signed deadline. Other statuses may arrive late only before observedAt + maxReportTTL. Late acceptance advances ordering while freshness remains false |
| Batch lifetime | CRE DON clock and Receiver block timestamp | Observation and deadline are part of the signed envelope | Reject mismatched epoch, destination or expired reports before committing |
| Upgrade authority | The stored upgrade authority address | Role separation is enforced on nomination and acceptance when enabled | Verify the nominee Safe configuration off-chain before assigning the role |


Deploy the updated anchor worker and update external readers before upgrading the proxy.
`getBatch(bytes32)` now returns four fields in order, `root`, `manifestHash`, `recordCount`
and `submittedAt`. Their storage offsets are unchanged. The worker also reads the previous
six-word result. Old six-field decoders cannot read the shorter result.

Upgrade the API before enabling ordered delivery. Verify that its CRE RPC serves the
destination chain and that every missing version has an approved publication. Existing
proxies continue from their stored versions. A replacement starts at v1. On each cron
execution, check the publication again before signing and retry undelivered versions
from Receiver state. Keep historical versions in review or revoked during catch-up.
A gap or conflicting hash requires investigation before continuing.

Pause the Receiver before changing its workflow binding. Deploy and verify the CRE artifact with
the epoch that will result from configuration and unpause (both increment it). Verify the paused binding and epoch
at the same finalized block before any Safe signature. Record the chain, proxy, block number,
block hash, paused flag, workflow ID, owner and epoch with the proposal. Defer signing if
finality cannot be verified. Encode that epoch into the approved `unpause(uint64)` transaction.
If it changes, review the new binding and artifact before approving another transaction. For an exhausted batch, correlate the worker's
acknowledgement by workflow ID, epoch and execution ID with CRE execution status. Gateway
acknowledgement alone cannot distinguish workflow rejection from later delivery failure. The worker
reconciles pending submissions during the delivery window even while the Receiver is paused.
Explicit request rejections such as HTTP 429 revoke the lookup credential and use a short
backoff until the attempt cap is reached. Exhaustion records the last explicit rejection.
Transport failures and gateway 5xx retain the reservation because delivery may be in flight.


### Forwarder retirement after the upgrade lock

| Identity | Authority | Frozen and live state | Cutover rule |
| --- | --- | --- | --- |
| Old Receiver | Original Forwarder and existing governance | Historical batch commitments and proof locations stay at the existing proxy | Stop new writes before switching Registry submission to the replacement |
| Replacement Receiver | Reviewed deployment with the new Chainlink Forwarder and three approved Safes | Separate proxy, workflow binding and epoch | Bind and verify the new destination before opening submissions |
| Registry batch | Original transaction and finalized Receiver evidence | Published proofs retain the stored chain and Receiver address | Adopt an already committed batch at its original Receiver. Only requeue an unresolved batch after its old attempts have settled and its commitment is absent |

1. Stop new Registry batch submissions. Drain pending delivery and reconcile each in-flight batch
   against the old Receiver. Pause the old Receiver through its emergency Safe and stop the old CRE
   workflow. Account for the last finalized block and preserve any commitments accepted before the pause.
2. Verify the replacement Forwarder's chain and address against Chainlink's deployment record. Deploy a
   new Receiver with the approved shared Safe or three distinct Safes, bind the new workflow, and configure CRE to sign for the new
   Receiver and its epoch.
3. Verify a finalized CRE delivery and the matching Registry proof on staging. Switch the deployment
   config for new submissions only. Keep historical proof links and the original Receiver readable.
   The worker follows the original Receiver for any reserved batch and never sends it automatically
   to the replacement without manual resubmission. Keep the old Receiver paused permanently.
   Manual resubmission retains the old address. The worker checks that the old Receiver is paused
   and the batch is absent at the same finalized block before reserving a send to the replacement.
   Resume batch creation after
   checking the live workflow and Receiver binding.

The upgrade lock makes the trusted Forwarder at the old proxy permanent. Rehearse this cutover
before locking the production proxy.
