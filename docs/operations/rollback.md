# Rolling back a release

A rollback redeploys the previous release's images — API, worker and web — onto the database the
newer release has already migrated. There are no down migrations, and there will not be: a
migration that removes what a newer release wrote cannot be checked the way a forward migration
is. So a rollback is safe only when **the previous release's code still works on the newer
schema**, and that is something to find out before the newer release ships, not during an
incident.

## CRE publication cutover and rollback

Migration 0179 adds a nullable issuance epoch. Apply it before starting the
new API. Older images omit that column. After rollback keep the column and
treat reports issued by those images as legacy observations on re-upgrade.

For a workflow replacement, pause any schedule and follow the
[API write freeze and drain checks](../../cdk/README.md#cre-batch-submissions-on-bsc).
Keep the worker running throughout the change. Before restoring the previous API
write setting, verify the binding, rejection of a mismatched key, batch lookup and
the delivery path. Verify a fresh observation if scheduled reporting is enabled.

### BSC mainnet rollback

The release before mainnet CRE support rejects `CRE_CHAIN_ID=56` and
`ANCHOR_SUBMISSION_CHAIN_ID=56` in the API. Its CRE worker accepts only chain 97.
A successful database drill alone cannot establish mainnet compatibility.

1. Freeze creation and resubmission on the current API and drain outstanding work
   as above. Keep the chain-56 worker and its configuration in place. If work
   remains or reconciliation is uncertain, keep writes frozen and deploy a
   forward fix. Never redirect mainnet batches to chain 97.
2. After activation, use only a rollback target verified with the mainnet selectors,
   Receiver binding and current database. If none is available, fix forward.
   Keep `ANCHOR_SUBMISSIONS_ENABLED=false` through verification. Restore the prior
   write setting only after the API, worker heartbeat and Receiver binding checks pass.
3. Only for an abandoned setup **before activation**, with no mainnet work, may
   the pre-mainnet images be restored. Follow the two-stage retirement procedure
   if a worker was provisioned. Omit `CRE_CHAIN_ID` and `ANCHOR_SUBMISSION_CHAIN_ID`
   from the old API, explicitly disable writes and verify the rendered deployment
   keeps the old chain worker off. Stop if those conditions cannot be met.

### Receiver binding during cutover

Follow the [Receiver upgrade procedure](contract-upgrade-design.md). Before each
Safe signature record chain, proxy, trusted forwarder, paused flag, workflow ID,
owner and epoch at one finalized block with its number and hash. Stop on drift
or unavailable finality. Confirm the actual deployed artifact ID and owner.

- For an unchanged active binding, match the current epoch. No transaction is needed.
- To replace an existing identity, have the emergency pauser call `pause()` if
  active. Read the confirmed paused epoch P. Deploy the replacement with
  `workflowEpoch` P+2. The owner calls `configureWorkflow(id, owner)` while paused,
  advancing to P+1. If the identity stays unchanged while paused, skip configuration
  and target P+1 for the live workflow.
- Before resuming, recheck the paused ID, owner and epoch against the reviewed
  artifact. The upgrade authority calls `unpause(reviewedEpoch)` with that
  **paused** epoch. Unpause increments it once. If the binding cannot be verified,
  leave the Receiver paused. A rollback must use the newly resulting epoch.

Confirm the finalized Receiver is active on the intended chain and proxy with the
expected forwarder, ID, owner and live epoch. Match both trigger configurations
to this binding, including `workflowEpoch` and the batch lookup URL for a shared
artifact. Verify the worker reads the new ID and epoch before new submissions.
Reconcile earlier executions by their original ID, epoch and execution ID.

## Before a release ships: run the drill

```sh
ADMIN_DATABASE_URL=postgres://postgres:...@127.0.0.1:5432/postgres \
FROM_REF=<release now running> TO_REF=<release about to ship> \
./scripts/ops/rollback-drill.sh
```

`ADMIN_DATABASE_URL` points at a throwaway cluster — the drill creates a database and the test
suites create login roles. It never needs a deployment platform.

| Step | What it shows |
|---|---|
| `TO_REF` migrates a fresh database | The schema the rollback will land on |
| `FROM_REF` runs its own migrate step | Whether the previous image starts at all. The runner skips migrations it does not know and rejects an applied migration whose checksum changed — if that happens, the previous image stops before the API starts |
| `FROM_REF`'s API and worker suites run on that database | Which code paths of the previous release break on the newer schema |

**If the drill fails, the release is not rollback-safe as written.** Two ways forward:

1. Make the migration compatible with the previous code (add before you require: new columns
   nullable or defaulted, new constraints and triggers only after the code that satisfies them
   has shipped once). Preferred — the rollback stays an image swap.
2. Ship it anyway and plan the rollback as a database restore (`scripts/ops/restore.sh`). Every
   write since the backup is lost, so the release notes must say so before it ships.

## Rolling back

1. For BSC, apply the [mainnet rollback checks](#bsc-mainnet-rollback) first.
   Redeploy only the compatible target images. The migrate step must print
   `No migrations to apply` — anything else means the database is not the one the drill checked.
   Stop there.
2. Check the stack from outside: `./scripts/ops/verify-deployment.sh <base-url>`.
3. Walk the golden path once by hand (sign in, upload, review, publish) — the drill covers the
   API and worker, not the web app against a live API.
4. Record what was rolled back, from which release to which, and the output of steps 1 and 2.

## What a rollback does not undo

- **Rows the newer release wrote stay.** Tables and columns the previous code does not know are
  ignored by it, not removed. Rolling forward again finds them as they were.
- **Anything already anchored stays on chain.** A rollback changes the software, not the chain.
- **The newer release's triggers and constraints stay in force.** They live in the database, so
  the previous code is held to them. A previous-release write path that does not satisfy them
  fails after the rollback — this is the most common drill failure.
