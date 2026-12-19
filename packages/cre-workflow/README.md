# `@mpc/cre-workflow` — Registry → Chainlink CRE proof of concept

A TypeScript Chainlink CRE workflow built on the official `@chainlink/cre-sdk` **1.25.0**
(pinned). It uses the Cron, HTTP, consensus, signed-report and EVM capabilities. The workflow supports BSC mainnet (56) for HTTP batches, BSC Testnet (97) and local Anvil (31337). It rejects mismatched chain names and IDs. A registered chain selector does not establish CRE DON capability availability.
It runs on a CRE DON, not on our servers, so it lives under `packages/` as a deployable
artifact (see the placement rule in `CONTRIBUTING.md`). Request and report shapes come
from `@mpc/api-contract/cre`, the same schemas the API route uses.

This replaces the earlier standalone Go workflow (`cre-sdk-go` 1.21.0). It keeps the Go
workflow's behaviour; the differences are listed under [Changes from the Go workflow](#changes-from-the-go-workflow).

**Release status** — BSC mainnet delivery awaits end-to-end verification.

## What the workflow does

The cron handler relays already-observed Registry status through the authenticated project
API using `cre.report` authorization. A service token needs the `cre_report` scope and `cre_reporter` role; ordinary operators and stewards remain authorized. Source collection runs separately through
the existing authenticated collection API **before** relay. That avoids duplicate side effects
and in-flight idempotency conflicts between DON nodes. Failed source lookups create Registry
receipts and can become an unavailable status. An API transport failure aborts relay instead
of inventing a status. No role or publication bypass is installed. CRE cannot create positive
expert reviews or approve a publication.

1. Validate the configuration (again, in the handler) and the scheduled trigger time.
2. Derive one idempotency key from the **scheduled trigger time**, the configured record,
   destination, epoch and TTL. The key is independent of the current time.
3. Fetch `REGISTRY_BEARER_TOKEN` (a Registry service token, scope `cre_report`) in DON mode. A
   missing or malformed secret stops the run before any HTTP call.
4. In node mode, `POST` with `ordered: true` and the configured `workflowEpoch`, then `GET` the same URL with
   `/{sequence}/publication` appended. The API checks the stored observation against
   the approved project version, hash and publication status. Both requests use the
   same token and `Idempotency-Key`, a 10-second timeout and no cache. The API checks
   the ordered POST snapshot and subject before returning the publication. Require identical validated reports.
5. Reach exact consensus on the canonical JSON and validate it again. Require the DON
   clock to satisfy `observedAt <= now < validUntil`. Only then encode the observation and request a signature.
6. Write the report to the receiver. Success requires `TX_STATUS_SUCCESS`, a successful
   receiver execution and a 32-byte transaction hash.

Deploy the API first. Configure its CRE chain RPC and verify the new workflow before
enabling sequential enforcement on the Receiver. Pause during rotation and use the
post-resume epoch. The cron handler advances at most one publication per execution.
It checks the destination version and hash against the approved publication before advancing. A lost delivery is retried from
chain state on the next tick. Empty destinations start at v1. Missing versions or RPC
failures stop progress. Revocation takes precedence over supersession. Other historical versions require review.
The manual workspace can still generate a latest-only observation without a chain read.
The verification request shares the Registry trust boundary and does not protect against
a compromised Registry. HTTP-triggered batch delivery is unchanged.

Before saving and again before signing, the API reads the Receiver state, pause flag,
epoch activation time, workflow ID and owner, both epochs and the maximum report lifetime at one
block per request. A paused Receiver, mismatched workflow epoch or observation before
activation blocks delivery. Both workflow fields must be nonzero. After RPC returns,
the API rechecks publication status, live evidence health, expiry and the approved hash at
the live Receiver version. Historical versions retain their fixed status. A retry returns
the original snapshot, but a changed status or expired observation blocks signing until
a new execution obtains a fresh report.

If issuance expires before storage, the POST returns a retryable 503 and rolls back the
key. If verification finds an expired stored report, the GET returns 409 with
`CRE_OBSERVATION_EXPIRED` and `retryable: false`. Start a new execution with a new key.
A 409 `CRE_DESTINATION_CHANGED` also requires a new execution key when the Receiver
has overtaken the immutable report. A missing or invalidated publication returns 404.
The workflow permits one extra GET in total with the original key and a valid OpenAPI
`ErrorEnvelope` with `retryable` set to true. It retries 409 `CONCURRENT_REQUEST` and
503 `PUBLICATION_EVIDENCE_BUSY` immediately. For 503 `CRE_CLOCK_BEHIND` the node waits
one second before the retry. The retry never repeats the POST. Malformed errors stop the run. If verification
still fails, the run stops before signing. Ordered issuance and verification limit each lock
wait to 1.5 seconds. Token and session resolution also limit lock waits to 1.5 seconds.
After authentication, manual issuance has no RPC and allows 2.5 seconds per lock.
Within each 10-second HTTP request, the API shares an 8.5-second budget across database
connection waits, statements and the Receiver read. A bounded 500 ms clock check after
rollback can still classify expiry. A retryable verification gap means the Receiver needs
an earlier version. Restore the predecessor before repeating the GET with the same key.
For a pre-upgrade observation, retain the exact UUID spelling and URL escapes when
retrying the POST or appending the publication path for the GET.
An ordered POST returns a retryable `CRE_PUBLICATION_GAP` when the next approved version
is missing, including version 1 on an empty Receiver. Retry after restoring that version.

The RPC must support EIP-1898. The API pins each
`eth_call` to the selected hash with `requireCanonical: true` and checks the hash again
after the calls. An unsupported provider blocks ordered delivery. Concurrent nodes queue
per project during database verification only. No database lock spans RPC calls. Each pinned Receiver read is limited to six seconds within the original API request deadline.
Choose a TTL within the Receiver limit even on the first delivery. The validity deadline
must exceed both the Registry clock and the selected block timestamp at issuance and
verification. If the pinned block precedes `observedAt`, the verification GET returns
retryable 503 `CRE_CLOCK_BEHIND`.

### Status verification cutover

Follow the [CRE cutover and rollback procedure](../../docs/operations/rollback.md#cre-publication-cutover-and-rollback).
Apply migration 0179 before starting the API. Coordinate any workflow replacement
with the Receiver, including the HTTP batch trigger when both share a binding.

### Verification outcomes

Ordered observations store their issuance epoch outside the signed payload.
The API validates the request digest before reading the Receiver. A lower RPC
epoch permits a retry. A higher epoch rejects the observation. For older rows
without an epoch, the digest must match the live epoch to allow signing.
A mismatch cannot distinguish rotation from a lagging RPC endpoint.

Each verification GET is read-only and independent. It compares the immutable
observation to an approved publication and one pinned Receiver snapshot. It
rechecks access and health under the publication barrier. If a time boundary
changes during health assessment, repeat the GET with the original key.
No lock spans a network call. The API does not persist other nodes' decisions
or promise that a later RPC endpoint sees the same chain head. A stale endpoint
can therefore lead to signing a report that fails at delivery. The Receiver
enforces the active workflow, epoch, lifetime, ordering, hash and revocation
rules at execution. Only the Registry can evaluate off-chain eligibility.

After resume, start a new execution using the new epoch. The DON also checks
its own clock before signing. A new sequence exceeds
both the stored project sequence and the on-chain sequence in the active epoch. Older
epochs retain version, hash and revocation constraints. An external sequence above
2^63−1 that exceeds local history requires reconciliation to preserve uint64 headroom.
A restored database must reconcile any same-version revocation mismatch before delivery.

The Registry report API owns the durable sequence and observation clock. Health and
`observedAt` share one post-lock evaluation clock; `validUntil` is derived from that time.
A slow evaluation that spends its TTL returns retryable `503 CRE_OBSERVATION_EXPIRED`
without persisting a report or an idempotency reservation. A failed execution may retry the
same key for a new assessment. Repeated node requests retrieve the same report instead of
generating timestamps or consuming sequence numbers. A previously issued report expires at
`validUntil`, so consumers must check freshness when reading it.

## Configuration

`config.example.json` holds every field; unknown fields (including the rejected
`collectUrl`/`collectBody`) fail the configuration.

- `reportUrl` must be HTTPS and must be exactly
  `/api/v1/projects/<uuid>/cre-reports`. `allowLocalHttp: true` permits HTTP **only** for
  literal `127.0.0.1`, `localhost` or `[::1]` in the isolated demo. User info, query strings
  (including a bare `?`), fragments, percent-encoding, dot segments and ports outside
  1–65535 are rejected. The CRE HTTP capability does not follow redirects and the workflow
  rejects non-2xx responses, so configure a direct endpoint.
- `chainName`/`chainId` must be `anvil-devnet`/`31337`, `binance_smart_chain-testnet`/`97` or `binance_smart_chain-mainnet`/`56`; the receiver must be a nonzero
  20-byte address and is canonicalised to lowercase.
- `ttlSeconds` is 1–3600, `gasLimit` a positive uint64. Scheduled observations require a
  `schedule` of 1–100 UTF-8 bytes and a `publicKey` of 1–200 UTF-8 bytes. The configuration document is at most 16 KiB and must be a
  single JSON document.

## Tests and build

```sh
pnpm --filter @mpc/cre-workflow test        # also part of `pnpm test:unit` and coverage
pnpm --filter @mpc/cre-workflow typecheck   # TypeScript 6.0 (what cre-compile uses)
pnpm --filter @mpc/cre-workflow build:wasm  # needs Bun >= 1.2.21; not run in CI
```

The tests use the SDK's own test runtime (`@chainlink/cre-sdk/test`) with its HTTP and EVM
capability mocks, so they exercise the real handler, secret lookup, node-mode request,
identical consensus, report generation and delivery outcomes. The SDK harness imports
`bun:test`; `vitest.config.ts` aliases it to Vitest and the root Vitest config extends that
file. These tests do not prove execution on a DON or a real forwarder transaction. The
separate contract tests cover receiver identity, replay and freshness.

Typecheck runs three projects. `tsconfig.src.json` checks `src/` **without Node types**, so
only the globals the CRE runtime provides (declared by the SDK) type-check and Node APIs such
as `fetch`, `setTimeout`, `process` or `node:fs` fail; `test/node/runtime-types.test.ts`
proves that. `tsconfig.json` checks the SDK-harness tests with Node types, and `test/node/`
holds Node-only tests (including the zod audit-exception lockfile guard) that import nothing
from the SDK.

`build:wasm` runs the SDK's `cre-compile`, which typechecks the workflow, checks runtime
compatibility and determinism, bundles with Bun and compiles to WASM with Javy. Bun is not a
repository dependency: install Bun **1.2.21 or newer** separately. The output
`dist/workflow.wasm` is ignored. `cre-compile` loads the TypeScript compiler API, so
`pnpm-workspace.yaml` links this package's TypeScript 6.0.3 into the SDK; the root
TypeScript 7 has no JavaScript API.

`cre-compile` fetches the Javy compiler on first use (`v8.1.0` from the
`bytecodealliance/javy` GitHub releases, via the SDK's Javy plugin). The SDK checks the
download against the `.sha256` file published **in the same release**, not against a hash
pinned in this repository, so it guards against corruption rather than a compromised
release. It then reuses `~/.cache/javy/<version>/` without checking again. Treat
`build:wasm` as a local, developer-machine build only; do not run it in CI or use its
output for deployment without verifying the Javy binary independently.

## Local CRE simulation

Install the [official CRE CLI](https://docs.chain.link/cre/getting-started/cli-installation/macos-linux).

1. Start an isolated Registry API and run `anvil --chain-id 31337 --block-time 1`.
   Leave interval mining enabled through verification. Transaction-only mining can
   leave the latest block behind the Registry observation even after the one-second
   GET retry. Check `cast block latest --field timestamp --rpc-url http://127.0.0.1:8545`
   against the Registry host clock. If the chain is still behind after retry,
   synchronize the clocks and start a new execution. Deploy the receiver with its
   forwarder and workflow identity restrictions intact.
2. Copy `config.example.json` to `config.local.json` (ignored) and set the project ID,
   approved public key and deployed receiver. Collect the source via
   `POST /api/v1/source-connections/:connectionId/collect` with the ordinary
   `{projectId, queryBasis}` request and wait for its receipt before relaying.
3. Provide `REGISTRY_BEARER_TOKEN` — a Registry **service token** for a `cre_reporter` service
   subject with scope `cre_report` (`pnpm --filter @mpc/api service-token create-subject` and
   `issue`, see `docs/operations/deployment.md`). It reaches only the report route and makes no
   person role effective. Provide it and
   `CRE_ETH_PRIVATE_KEY` for an **isolated local test account** through the environment or
   an ignored `.env`. Never commit real credentials.
4. The CLI requires a Chainlink account login or `CRE_API_KEY`, even for local simulation.
   With that access, from this directory (`workflow.yaml` points at `./src/main.ts`):

```sh
cre workflow simulate . --target local --config config.local.json --non-interactive
```

Without `--broadcast` no transaction is broadcast. Local-chain broadcast needs the forwarder
and workflow metadata that the receiver expects; never disable receiver identity checks to
make a simulation pass. No DON deployment, paid execution or public-chain transaction is part
of this proof of concept. CLI1.39.0 has compiled and initialized this package and created a report through
an isolated synthetic Registry API. Receiver delivery still failed in that run;
full CLI simulation is not verified.

## Report protocol

Request: `POST /api/v1/projects/:projectId/cre-reports`, Bearer authentication,
`Content-Type: application/json`, `Idempotency-Key` header, JSON body
`{publicKey, chainId, receiver, ttlSeconds, workflowEpoch, ordered: true}` with a lowercase receiver.

The response must contain exactly these nine fields (at most 16 KiB). Unsigned integers are
decimal strings except `status`, a JSON integer:

```text
(uint256 chainId, address receiver, bytes32 recordId, uint64 registryVersion,
 bytes32 contentHash, uint64 observedAt, uint64 validUntil, uint64 sequence, uint8 status)
```

The observation encodes to 288 bytes. The workflow appends its configured `workflowEpoch`
as a tenth ABI word and signs the full 320-byte receiver payload. Read the epoch from the
proxy after binding the workflow and refresh the configuration after rotation or resume. `recordId = keccak256(UTF8("mpc-registry:project:" + publicKey))`. Chain, receiver
and record identity must equal the configuration before signing; the content hash must be
nonzero lowercase hex; `0 < validUntil − observedAt ≤ ttlSeconds ≤ 3600`. Status values
1–5 are passed through unchanged and never invented: 1=current observation,
2=needs-review, 3=revoked, 5=unavailable; 4 is reserved by the receiver and not emitted by
the API. Every signature requires an unexpired report. The Receiver can still
record a delayed non-`CURRENT` observation before `observedAt + maxReportTTL`.
Its original `validUntil` remains the exclusive freshness deadline. Batch and
`CURRENT` delivery must finish before `validUntil`.

The official chain-selectors registry pins Anvil to `7759470850252068959`. The EVM client uses the selector for the validated chain/name pair.

### BSC mainnet

The `production` target registers `registry-batches-mainnet` in the Chainlink private registry and sends batch reports to BSC (56).
Follow the [release procedure](../../docs/operations/mainnet-contract.md#cre-delivery-readiness).
Only HTTP batch delivery is supported on mainnet. Leave the schedule empty and omit the
project observation settings and bearer secret. Use an explicit epoch and disable local HTTP.

### Batch commitments

Set `anchorTriggerSigner` to the authorized EVM address and `schedule` to an empty string
for HTTP-only delivery and provide the Registry commitment endpoint as `batchLookupUrl`. The trigger takes a batch ID and CRE reads the persisted commitment before signing with a bounded lifetime. Project observation settings `publicKey` and `reportUrl` are optional in this mode. The workflow validates the batch fields, chain, receiver and epoch
before signing. The Receiver accepts status observations and batch commitments independently.

### Idempotency key

`cre-ordered-v2-<keccak256(json)>-report` identifies an ordered request. The digest uses
`[reportUrl, publicKey, chainId, lowercaseReceiver, ttlSeconds, "<seconds>", nanos]`
with Go JSON escaping. Epochs above 1 append the epoch string to that array.
The API scopes ordered reservations to the authenticated subject and ordered operation.
Manual requests and other subjects cannot reserve those keys. Keep the workflow subject
stable for retries. The prefix separates ordered requests from legacy `cre-<digest>-report` reservations.
Finish or stop legacy executions before switching artifacts. Retrying a legacy tick with
the new workflow creates a separate observation. Retries within the ordered workflow
reuse the committed observation without a new RPC call. The golden tests verify the
digest and the distinct prefixes.

## Changes from the Go workflow

- HTTP timeout is 10 seconds (the CRE capability maximum) instead of 20.
- Every error is a fixed message. Thrown HTTP, secret, consensus, signing and EVM capability
  errors are replaced, because node-mode errors are forwarded to consensus and logs. No
  credential, response body or transport error text reaches an error or log.
- Validation is equal or stricter: the report receiver, record ID and hashes must already be
  lowercase (the API contract emits only lowercase); configuration field names are
  case-sensitive; the URL scheme must be lowercase; hosts must be plain DNS/IPv4 names or a
  bracketed IPv6 literal that the WHATWG URL parser accepts; an empty port (`host:`) and
  dot segments are rejected; `allowLocalHttp` must be a boolean when present. A JSON number
  written as `2.0` for `status` is accepted as `2` (Go rejected it); the canonical consensus
  JSON is identical either way.

## Licence

`@chainlink/cre-sdk` is licensed under the **Business Source License 1.1**, not an
open-source licence. Its Additional Use Grant reads "Any uses listed and defined in this
repository", but the SDK repository lists and defines no such uses, so whether production use
is granted is ambiguous. The licence converts to MIT on the Change Date, **20 May 2029** (or
four years after a version's first publication, if earlier). The maintainers accepted this
ambiguity for this proof of concept; reassess it before any production deployment. A built
`dist/workflow.wasm` contains SDK code and is subject to that licence. This repository does
not relicense upstream code.

## Verification boundary

Local evidence: SDK-harness tests of the handler and protocol, Go golden vectors, typecheck
and a local `cre-compile` WASM build. DON consensus, deployed forwarder metadata, external
chain delivery, complete CLI simulation and operating costs remain unverified. Report contract checks
and the SDK test harness separately from any live CRE evidence.

Official references:

- [TypeScript SDK](https://github.com/smartcontractkit/cre-sdk-typescript)

## Dev workspace (BSC Testnet 97)

Deploy the Receiver proxy using [the contract instructions](../../contracts/README.md).
Set `CRE_CHAIN_ID=97` and `CRE_CHAIN_RPC_URL` on the API; keep the anchor settings unchanged.

Open a project, then **CRE**. The workspace reads the API's configured CRE chain, checks for a published version, and links to publication when another Disclosure Approver is still needed. Enter the deployed RegistryStatusReceiver address and observation TTL, then **Generate report**. This persists an observation; it does not start CRE or send a transaction. **Refresh reports** retrieves the latest 20 observations, including ones requested by CRE.

**Check receiver** reads `getState(recordId)` using the API's configured `CHAIN_RPC_URL`. The RPC must report the same chain ID. The read is pinned to one block, compares all nine fields, and shows transport freshness separately. Matching current state is evidence of a receiver observation, not proof of a particular transaction, DON execution or finality. A read failure means unavailable, not missing delivery.

**Download workflow configuration** saves `config.dev.json` without credentials. It uses the current site origin; verify that the CRE executor can reach that endpoint before using it. The existing internal dev ALB is not automatically exposed by this change. Keep `REGISTRY_BEARER_TOKEN` in CRE secret storage. The `dev` target in `project.yaml` selects BSC Testnet RPC; `workflow.yaml` selects `config.dev.json`. `config.dev.example.json` contains placeholders and cannot be used as-is.

For BSC Testnet (97), use the [current Receiver record](../../docs/operations/cre-receiver-deployment.json)
to check the proxy and binding. Read the live epoch from the proxy. The HTTP batch workflow
can keep its existing binding across an implementation-only upgrade when its report
format and destination are unchanged. Confirm a finalized delivery separately.

Before enabling scheduled status reports, verify Forwarder support, API reachability,
the scoped service credential and the ordered publication check. The Receiver accepts
one workflow identity at a time. To retain batch delivery, configure both triggers on
the same workflow and [rotate the binding](../../docs/operations/contract-upgrade-design.md).
Verify the batch and status paths separately after the rotation.
