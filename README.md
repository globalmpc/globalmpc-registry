# MPC Registry

[![Build and coverage](https://github.com/globalmpc/globalmpc-registry/actions/workflows/public-quality.yml/badge.svg?branch=main)](https://github.com/globalmpc/globalmpc-registry/actions/workflows/public-quality.yml)
[![CodeFactor](https://www.codefactor.io/repository/github/globalmpc/globalmpc-registry/badge)](https://www.codefactor.io/repository/github/globalmpc/globalmpc-registry)
[![App coverage](https://img.shields.io/codecov/c/github/globalmpc/globalmpc-registry/main?flag=app&label=App%20coverage)](https://app.codecov.io/gh/globalmpc/globalmpc-registry)
[![Contract coverage](https://img.shields.io/codecov/c/github/globalmpc/globalmpc-registry/main?flag=contracts&label=Contract%20coverage)](https://app.codecov.io/gh/globalmpc/globalmpc-registry)
[![CodeQL](https://github.com/globalmpc/globalmpc-registry/actions/workflows/public-codeql.yml/badge.svg?branch=main)](https://github.com/globalmpc/globalmpc-registry/actions/workflows/public-codeql.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/globalmpc/globalmpc-registry/badge)](https://scorecard.dev/viewer/?uri=github.com/globalmpc/globalmpc-registry)
[![RegistryStatusReceiver audited by CertiK](https://img.shields.io/badge/CertiK-Audited-2362E8)](https://skynet.certik.com/projects/mpc)
[![RegistryStatusReceiver audited by Beosin](https://img.shields.io/badge/Beosin-Audited-087F68)](https://beosin.com/audits/GlobalMPC_202612211318.pdf)

MPC is developing infrastructure for mining real-world assets (RWAs).

This repository contains the evidence registry and review workspace for that project,
with **BNB Smart Chain (BSC)** as its intended production network. Project teams organize
supporting evidence, reviewers sign their findings, and approvers decide which records
can be published. A public Explorer lets readers inspect published records and their proofs.

**Status:** The BSC mainnet Receiver is deployed. End-to-end production batch delivery remains unverified.

## Technology Stack

- **Blockchain:** BNB Smart Chain; local Anvil for development.
- **Smart contracts:** Solidity 0.8.28, OpenZeppelin 5.6.1.
- **Frontend:** Next.js, React, TypeScript, viem.
- **Backend:** Fastify, PostgreSQL, S3-compatible storage, ClamAV in a separate scanner container.
- **Development:** Foundry 1.8.5, forge-std 1.17.0, pnpm 10.33.0.

## Supported Networks

- **BNB Smart Chain Mainnet (Chain ID: 56)** — RegistryStatusReceiver for HTTP batch commitments.
- **BSC Testnet (Chain ID: 97)** — RegistryStatusReceiver for CRE reports and batch commitments.
- **Local Anvil (Chain ID: 31337)** — development and automated testing.

## Contract Addresses

| Network | Contract | Address |
|---|---|---|
| BSC Mainnet (56) | RegistryStatusReceiver proxy | [`0x302B23F11Afc3B20CE91396fc18C50d8851151Ba`](https://bscscan.com/address/0x302B23F11Afc3B20CE91396fc18C50d8851151Ba) |
| BSC Mainnet (56) | RegistryStatusReceiver implementation | [`0x6D74fA4790e9601322ed78fc7C8f45C14Ca928db`](https://bscscan.com/address/0x6D74fA4790e9601322ed78fc7C8f45C14Ca928db) |
| BSC Testnet (97) | Active RegistryStatusReceiver proxy | [`0x196775748613982cad018053fD7c73cc421a6911`](https://testnet.bscscan.com/address/0x196775748613982cad018053fD7c73cc421a6911) |
| BSC Testnet (97) | Active RegistryStatusReceiver implementation | [`0x4e50F6F1990168ac484a47daf94B7979cD4c05e3`](https://testnet.bscscan.com/address/0x4e50F6F1990168ac484a47daf94B7979cD4c05e3) |

Configure BSC clients with the Receiver proxy address. Historical proofs retain the
chain ID and contract address that committed them.

See the [mainnet deployment](contracts/README.md#current-bsc-mainnet-receiver) and
[testnet upgrade](contracts/README.md#current-bsc-testnet-receiver) records.

Local development and CI create their own contract addresses.

## Security Audits

CertiK and Beosin independently audited the `RegistryStatusReceiver` smart contract.
Both reports identify the BSC mainnet proxy and implementation listed above.

| Auditor | Final report date | Audit record |
|---|---|---|
| CertiK | December 21, 2026 | [Mineral Project Coin (MPC)-2026-12 on Skynet](https://skynet.certik.com/projects/mpc) |
| Beosin | December 21, 2026 | [GlobalMPC audit report (PDF)](https://beosin.com/audits/GlobalMPC_202612211318.pdf) |

## BNB Chain Configuration

BNB Smart Chain is set as the target network in these files:

- [`packages/domain/src/chains.ts`](packages/domain/src/chains.ts) — the one list of supported
  chains: 56 (BSC mainnet), 97 (BSC testnet) and 31337 (local chain).
- [`apps/api/src/config.ts`](apps/api/src/config.ts) — `CHAIN_ID` accepts only those chains; any
  other value stops the API at startup.
- [`apps/api/src/bootstrap.ts`](apps/api/src/bootstrap.ts) — applies the same rule when the
  registry is initialized; `BOOTSTRAP_CHAIN_ID` defaults to `CHAIN_ID`.
- [The anchor worker](apps/anchor-worker/src/anchor-config.ts) requests CRE delivery on BSC
  mainnet or testnet. Safes govern the Receiver independently of delivery.
- [`contracts/foundry.toml`](contracts/foundry.toml) — declares a `bsc` RPC endpoint read from
  `BSC_RPC_URL`.
- [`docs/operations/mainnet-contract.md`](docs/operations/mainnet-contract.md) — the BSC mainnet (Chain ID 56)
  deployment record and production activation checks.
- [`.env.example`](.env.example) — defaults to the local chain (31337) for development.

## Workspace roles

- **Project member** (`project_member`): project data and governance within its assigned scope.
- **Reviewer and approver** (`reviewer`): curation, qualified review and independent approval.
- **Platform administrator** (`administrator`): accounts, security and Registry operations.

`scan_service` and `cre_reporter` are service-only identities. Anonymous public
reading needs no grant; temporary break-glass access is separate. Role membership
does not replace credentials, review assignment or project scope. An administrator may
publish their own project draft prepared for administrator publication when it contains no
personal identifiers, has independent approval for the exact draft, and passes the existing publication checks. This applies to both
Registry-wide administrators and administrators whose grant covers the project. Other
publication decisions require an independent reviewer.
Migration137 preserves live project reach and historical audit/signature data;
unapproved requests for old roles are withdrawn and must be proposed again.
An invited person signs in with a supported provider or a verified email code.
Reviewers and administrators need a verified identity. Review signatures require
the bound wallet; accepting an invitation grants only its recorded role and scope.

A workspace administrator can invite a person with a role and access to one project or
the organisation’s projects. An administrator invitation grants workspace-wide access.
A verified first sign-in activates the invitation once. Reviewer and administrator
invitations record the inviter’s identity verification basis. Account-only invitations
continue to work for people whose access will be decided later.

Development demo coverage is seeded from project-bound synthetic requirements and the real
evaluator. Existing demo data and signed/public history are preserved; see
[development demo data](docs/operations/dev-demo.md).

## CRE Receiver

CRE reports are delivered to the upgradeable RegistryStatusReceiver proxy, which can also store batch commitments. Deployment,
workflow binding and upgrades are documented in the [contract README](contracts/README.md)

For BSC mainnet HTTP batches, follow the [chain 56 release procedure](docs/operations/mainnet-contract.md#cre-delivery-readiness).

Set `CRE_CHAIN_ID=97` and `CRE_CHAIN_RPC_URL` on the API for BSC Testnet delivery.
These settings do not change the existing anchor's `CHAIN_ID` or RPC.
Project → CRE generates observations and downloads workflow configuration;
the CRE workflow must be registered and run separately.

## Current Features

- **Project workspace:** register mining-asset projects and organize documents, source
  receipts and supporting claims.
- **Review and approval:** wallet authentication, signed evidence reviews, readiness
  assessments and separate human approval decisions.
- **Registry publication:** versioned public records with revocation and supersession history.
- **On-chain proof workflow:** Merkle batching, anchor submission, confirmation tracking
  and inclusion proofs, exercised on the local chain.
- **Explorer and audit:** inspect published records, verify proofs and trace recorded actions.

The workflow is:

`Project registration → Evidence → Signed review → Approval → Publication → Anchor → Public proof`

Anchoring proves that a published record was included in a batch. It does not independently
verify the underlying mining asset or confer ownership or regulatory approval.

## Run Locally

Requires Node.js 26.12.1+ (the 26 line the images and CI run); pnpm 10.33.0, Foundry 1.8.5 and Docker Compose. Docker images (Alpine) and CI use Node.js 26.15.1, which includes the October 2026 eMudhra CA security fix (26.12.1).

```bash
pnpm install --frozen-lockfile
git submodule update --init --recursive
docker compose -f docker/docker-compose.yml up --build
```

Open **http://localhost:3000**. Compose starts the web app, API, background workers,
PostgreSQL, object storage, file scanner and local Anvil chain. The initial stack has no
published project records. Local Anvil runs without on-chain delivery. For BSC Testnet,
set `CRE_CHAIN_ID=97`, `CRE_CHAIN_RPC_URL`, `CRE_RECEIVER_ADDRESS` and
`CRE_TRIGGER_SIGNER_PRIVATE_KEY` for the Compose stack. Set `ANCHOR_WORKER_EXPECTED=true` and `ANCHOR_SUBMISSIONS_ENABLED=true`
only after configuring the workflow and run `docker compose -f docker/docker-compose.yml --profile anchor up -d`.

Use a dedicated Testnet workflow. Route HTTPS GET requests for `/api/v1/public/cre-batches/*`
to the Compose API sharing the worker's database. Preserve the path and Authorization header,
disable caching and keep bearer tokens out of logs. Set the workflow's `batchLookupUrl` to
`https://<your-host>/api/v1/public/cre-batches`. CRE appends the batch ID and Receiver.
A shared development API cannot read local reservations. Deploy the workflow for chain 97
with the worker's trigger signer authorized and bind its ID and epoch to the Testnet Receiver.

Compose expects a worker heartbeat when submissions are enabled. To freeze new requests
while monitoring pending work, keep the `anchor` profile running and set
`ANCHOR_SUBMISSIONS_ENABLED=false` and `ANCHOR_WORKER_EXPECTED=true`.

Upgrading a stack created before the switch to the Chainguard MinIO image: that image runs as
uid 65532, so an existing root-owned `miniodata` volume makes MinIO fail with "file access
denied". Re-own only that volume — `docker compose down -v` would also delete the PostgreSQL
volume. Pass the same `-p` you started the stack with, if any:

```bash
docker compose -f docker/docker-compose.yml stop minio
docker compose -f docker/docker-compose.yml run --rm --no-deps -u 0 --entrypoint chown minio -R 65532:65532 /data
```

See the [deployment guide](docs/operations/deployment.md) for configuration locations,
secret injection, observability and worker operation. The same guide links the backup,
restore and release rollback procedures.

## Next Steps

- For a chain profile rollback, keep historical profiles in both Gateway and Relayer configuration and set `active: true` on the version that should accept new payments. Only one profile per chain can be active. When omitted, new payments use the highest configured version that has not been marked `active: false`.
- For chain 31337 signing, run the Payments relayer on the same host as Anvil so the RPC uses loopback. The Payments Compose overlay supports testnet signing.
- Payment deployment pauses new orders until the deployed signer passes its database and RPC checks. Existing payments, refunds, and webhooks remain available to the worker. A failed probe keeps new orders paused until deployment succeeds.
- Complete staging validation and production configuration.
- Validate the united RegistryStatusReceiver and canonical batch submission flow before BNB Smart Chain mainnet deployment.
- Record the deployed address and verification link above.

Asset token issuance, trading and custody are outside this registry's current functionality.

---

Maintained by [Global MPC (Mineral Project Coin)](https://globalmpc.tech). Official site: https://globalmpc.tech

Published versions created with serialization v2 commit a frozen review bundle as
well as the public record. Authorized workspace readers can download the signed
review proof from Publication and check it at `/verify`, then compare its leaf
with the anchor inclusion proof. Original documents and review bodies stay off
chain; only hashes are anchored. Legacy v1 proofs retain their original meaning.
Older reviews without stored signing context are identified as unavailable for
independent signature verification; historical proof does not establish current
reviewer standing or factual truth.
