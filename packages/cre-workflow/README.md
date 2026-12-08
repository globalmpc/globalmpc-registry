# `@mpc/cre-workflow` — Registry → Chainlink CRE proof of concept

A TypeScript Chainlink CRE workflow built on the official `@chainlink/cre-sdk` **1.24.0**
(pinned). It uses the Cron, HTTP, consensus, signed-report and EVM capabilities. The allowlisted chains are BSC Testnet (97), local Anvil (31337) and opBNB testnet (5611); mismatched chain/name pairs and every other chain are rejected. A registered chain selector does not establish CRE DON capability availability.
It runs on a CRE DON, not on our servers, so it lives under `packages/` as a deployable
artifact (see the placement rule in `CONTRIBUTING.md`). Request and report shapes come
from `@mpc/api-contract/cre`, the same schemas the API route uses.

This replaces the earlier standalone Go workflow (`cre-sdk-go` 1.21.0). It keeps the Go
workflow's behaviour; the differences are listed under [Changes from the Go workflow](#changes-from-the-go-workflow).

**Status: proof of concept. Live CRE execution has never been verified.**

## What the workflow does

The cron handler relays already-observed Registry status through the authenticated project
API using `cre.report` authorization. A service token needs the `cre_report` scope and `cre_reporter` role; ordinary operators and stewards remain authorized. Source collection runs separately through
the existing authenticated collection API **before** relay. That avoids duplicate side effects
and in-flight idempotency conflicts between DON nodes. Failed source lookups create Registry
receipts and can become an unavailable status. An API transport failure aborts relay instead
of inventing a status. No role or publication bypass is installed. CRE cannot create positive
expert reviews or approve a publication.

1. Validate the configuration (again, in the handler) and the scheduled trigger time.
2. Derive one idempotency key from the **scheduled trigger time**, the configured record and
   domain, and the complete request body (including TTL). The workflow never reads a clock.
3. Fetch `REGISTRY_BEARER_TOKEN` (a Registry service token, scope `cre_report`) in DON mode. A
   missing or malformed secret stops the run before any HTTP call.
4. In node mode, `POST` the report request with a 10-second timeout and caching off, validate
   the response strictly, and return canonical JSON.
5. Reach exact (identical) consensus on that canonical JSON, validate it again, ABI-encode it
   and only then request a signed report.
6. Write the report to the receiver. Success requires `TX_STATUS_SUCCESS`, a successful
   receiver execution and a 32-byte transaction hash.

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
- `chainName`/`chainId` must be `anvil-devnet`/`31337`, `binance_smart_chain-testnet`/`97` or `binance_smart_chain-testnet-opbnb-1`/`5611`; the receiver must be a nonzero
  20-byte address and is canonicalised to lowercase.
- `ttlSeconds` is 1–3600, `gasLimit` a positive uint64, `schedule` 1–100 UTF-8 bytes and
  `publicKey` 1–200 UTF-8 bytes. The configuration document is at most 16 KiB and must be a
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

1. Start an isolated Registry API and Anvil. Deploy the receiver with its forwarder and
   workflow identity restrictions intact.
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
`{publicKey, chainId, receiver, ttlSeconds}` with a lowercase receiver.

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
the API. `validUntil` is a transport deadline, not a licence or professional-approval expiry.

The official chain-selectors registry pins Anvil to `7759470850252068959` and opBNB testnet 5611 to `13274425992935471758`. The EVM client uses the selector for the validated chain/name pair.

### Batch commitments

Set `anchorTriggerSigner` to the authorized EVM address and `schedule` to an empty string
for HTTP-only delivery and provide the Registry commitment endpoint as `batchLookupUrl`. The trigger takes a batch ID and CRE reads the persisted commitment before signing with a bounded lifetime. Project observation settings `publicKey` and `reportUrl` are optional in this mode. The workflow validates the batch fields, chain, receiver and epoch
before signing. The Receiver accepts status observations and batch commitments independently.

### Idempotency key

`cre-<keccak256(json)>-report`, where `json` is the array
`[reportUrl, publicKey, chainId, lowercaseReceiver, ttlSeconds, "<seconds>", nanos]`
serialised with **Go `encoding/json` escaping** (`<`, `>`, `&`, U+2028 and U+2029 written as
`\u00xx`/`\u2028`/`\u2029`). Replicating Go keeps the key space identical to the previous
workflow, so a scheduled run retried across the migration reuses the same Registry
reservation instead of creating a second report. `test/golden.test.ts` pins vectors captured
from the Go workflow. Strings containing lone UTF-16 surrogates have no UTF-8 form and are
rejected in the configuration rather than hashed differently from the API.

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

## Dev workspace (BSC Testnet97)

Deploy the Receiver proxy using [the contract instructions](../../contracts/README.md).
Set `CRE_CHAIN_ID=97` and `CRE_CHAIN_RPC_URL` on the API; keep the anchor settings unchanged.

Open a project, then **CRE**. The workspace reads the API's configured CRE chain, checks for a published version, and links to publication when another Disclosure Approver is still needed. Enter the deployed RegistryStatusReceiver address and observation TTL, then **Generate report**. This persists an observation; it does not start CRE or send a transaction. **Refresh reports** retrieves the latest 20 observations, including ones requested by CRE.

**Check receiver** reads `getState(recordId)` using the API's configured `CHAIN_RPC_URL`. The RPC must report the same chain ID. The read is pinned to one block, compares all nine fields, and shows transport freshness separately. Matching current state is evidence of a receiver observation, not proof of a particular transaction, DON execution or finality. A read failure means unavailable, not missing delivery.

**Download workflow configuration** saves `config.dev.json` without credentials. It uses the current site origin; verify that the CRE executor can reach that endpoint before using it. The existing internal dev ALB is not automatically exposed by this change. Keep `REGISTRY_BEARER_TOKEN` in CRE secret storage. The `dev` target in `project.yaml` selects BSC Testnet RPC; `workflow.yaml` selects `config.dev.json`. `config.dev.example.json` contains placeholders and cannot be used as-is.

Before live execution, confirm CRE platform EVM capability and forwarder support on97, deploy the receiver with the real forwarder/workflow identity, provision a scoped service credential, and make the report API reachable to that executor. The chain-selectors registry alone is not evidence of capability availability. Receiver addresses and deployment evidence are recorded in [the contract deployment record](../../docs/operations/cre-receiver-deployment.json). API reachability and live CRE execution must be verified separately.
