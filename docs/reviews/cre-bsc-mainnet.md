# CRE batch delivery on BSC

Baseline commit b2f533f35c8753bdf2756871080d12476395c762. The release changes the offchain delivery path only.

| Scope and authority | Inputs and lifetime | Decision in priority order |
|---|---|---|
| CRE organization manages the private workflow | Live CRE access controls registration, updates and suspension. The BSC proxy stores the approved workflow ID and owner. | Confirm the organization and production name before deploying. Verify the returned identity before requesting a Safe binding. |
| Mainnet RPC and receipt checks | CDK checks the configured CRE endpoint. The worker validates the resolved secret before connecting. Receipts remain bound to their original chain. | Chain 56 requires HTTPS. CRE on 56 and 97 requires both 12 confirmations and a finalized block. A finalized receipt with 11 confirmations stays included. |
| Operator selects the Registry chain and CRE destination | Deployment settings, checked at startup | Reject mainnet/testnet mixing before queuing. Allow BSC 56 with 56, BSC 97 with 97, and the existing local 31337 to testnet 97 path. CDK deploys only the CRE batch worker and requires an explicit opt-in. |
| Retry | The persisted chain and Receiver identify the original attempt. | Reject chain moves. Reconcile before changing the Receiver. |
| CDK trigger signer | Deployment input for an enabled worker. | Reject malformed, out-of-range or known public signing keys before opening writes. Never log key material. |
| API startup | Deployment settings select the submission chain. | Require explicit submission enablement on mainnet. |
| CDK deployment with submissions disabled | Observation chain belongs to the API. Old signer, contract and cap values cannot grant delivery authority. | Omit the anchor service, disable mutations and validate any observation chain against the Registry environment. Missing trigger credentials are allowed. |
| Cutover | The operator confirmed no outstanding batches. | Freeze submissions and verify the drain before deployment as described in [the rollout procedure](../../cdk/README.md). CDK has no live queue access. |
| Worker monitoring | CDK declares whether the anchor service should run. The persisted heartbeat belongs to the worker, independent of API write permission. | Keep raw heartbeats. Suppress stale alerts only for explicitly absent anchor workers on the same scrape target. With no declaration keep existing alerts. Re-enable monitoring on rollout, including missing first heartbeat. |
| CDK deployment with submissions enabled | Live opt-in plus complete worker settings for BSC. | Reject missing or incompatible batch targets. The API opens submissions only for a configured CRE worker. |
| API write freeze | The operator can set ANCHOR_SUBMISSIONS_ENABLED=false independently of live worker presence. | Deny creation and resubmission. Existing queued work and receipt tracking continue. An explicit true cannot enable writes without a configured CRE worker. |
| Deployment verification | Only the current scrape declares anchor presence. | Skip the anchor heartbeat only for an explicit zero. Keep checks for other workers and for undeclared or expected anchor workers. |
| Stack selection | The deployment operator supplies live configuration for API and worker services. | Invalid CRE chain pairs prevent delivery. Report service errors on those stacks only. Do not interrupt construction of data or migration stacks. |
| Administrator creates a batch for one project | Freeze the transaction chain and commitment on creation | On retry reconcile the existing batch first. Never reinterpret an existing testnet commitment as a mainnet submission. |
| Receiver administrator binds the workflow | Worker reads the live identity, pause state and epoch from the configured proxy. Workflow deployment pins chain selector, proxy, signer and epoch. | Reject unknown pairs and mismatched trigger domains before lookup. A paused or unbound receiver prevents submission. Verify the receiver event and finality before confirming. |
| Authorized HTTP signer triggers the workflow | Registry lookup token is scoped to a batch and receiver. Only the Registry supplies the commitment. | Mainnet requires an HTTP batch trigger, explicit epoch and HTTPS lookup. No scheduled reporting. |

Exercise accepted pairs, both directions of a network mismatch, disabled delivery, trigger payload encoding and reconciliation. Live delivery, release credentials and independent security review require separate verification.

See [CRE-only delivery](cre-only-delivery.md) for final retry, binding and receipt decisions.
