# Registry payments

Run the payments stack alongside Registry using `docker/docker-compose.payments.yml`. The Gateway and Relayer share one database role scoped to the payments database. Treat both services and their database credential as one settlement trust boundary. The Relayer signs in-process. Its signing connection uses a separate database role with write access limited to gas reservations. The deploy migration pins the envelope key fingerprint. Changing the key requires a coordinated rotation procedure before rollout. Keep published chain profiles and token metadata available during rolling deploys. To retire an integration payment method, pause new orders, allow existing orders to drain, then remove the method from the integration configuration. Historical method rows remain available. The widget is a static site without database access or backend credentials. New databases load `db/001-baseline.sql`. Add subsequent migrations in `db/` without rewriting applied files. Reviewed checkout and API specifications are in `.github/designs/payments`.

- `payments-gateway` authenticates integrating backends, creates chain-scoped orders and widget sessions, verifies Permit2 signatures, and reserves refunds.
- `payments-widget` supplies the static checkout and operator refund screens. Open the issued URL with a browser supporting an injected EVM provider, then check the payment through the Gateway. Redirects and callbacks do not confer Registry access.
- `payments-relayer` broadcasts payment attempts, reconciles finalized token transfers for payments and refunds, and publishes signed webhooks. Refunds are sent by the original recipient EOA and use its own gas balance.

## Local configuration

Copy `config.example.json` outside the Git checkout and replace the sample integration credential and relayer fields. Set `PAYMENTS_CONFIG_FILE` to its absolute path. The default Widget and Gateway listen at ports 4408 and 4407.

Compose is an isolated development fixture. The Relayer exits before serving health checks unless each active chain has a matching signer. For Compose use the chain-97 test signer settings below. The default PostgreSQL login owns its database and can override local signing controls. Use the deployment migration and restricted roles to validate database privilege boundaries. For Compose, set `PAYMENTS_DB_PASSWORD`, `PAYMENTS_DATABASE_URL` (pointing to `payments-db:5432/payments`), `PAYMENTS_SESSION_KEY` (at least 32 random characters), and `PAYMENTS_ENCRYPTION_KEY` (32 random bytes in hex). Use URL encoding for the database password in the connection string. The deployment validates a decoded Payments database runtime password of at least 32 characters.

```sh
docker compose -f docker/docker-compose.payments.yml up --build
```

For a manually managed empty database, apply the SQL files in `db/` in numerical order before starting the services. Run `pnpm --filter @mpc/payments-gateway start` and `pnpm --filter @mpc/payments-relayer start` to run the backend processes separately. For hosts outside Compose, both use `DATABASE_URL`.

## Static widget deployment

The **Payments widget static build** workflow uses fixture configuration for pull requests and main pushes. To get a publishable artifact, manually run the workflow from `develop` with target `develop`, or from `main` with target `production`. Download the environment-specific artifact from the completed release job.

| Environment | Widget and browser-facing Gateway origin | Reown repository variable | Artifact |
|---|---|---|---|
| Develop | `https://dev-widget.globalmpc.tech` | `PAYMENTS_DEV_REOWN_PROJECT_ID` | `payments-widget-develop` |
| Production | `https://widget.globalmpc.tech` | `PAYMENTS_PROD_REOWN_PROJECT_ID` | `payments-widget-production` |

The public Reown project ID enables the wallet picker. Allow the matching widget origin in that environment's Reown project. Route the browser-facing `/v1/checkout-sessions/*` and `/v1/refund-checkout-sessions/*` paths to the private Gateway through the widget's edge distribution.

Publish the artifact's `site/` directory. Configure the static host to serve `index.html` with status 200 on `/checkout/*` and `/refund/*`, and apply the generated security headers. The artifact includes `_redirects`, `_headers` and an Nginx config. The same-origin API routes keep browser requests on the widget hostname.

For a local Compose checkout, build a widget fixture whose CSP and API target match the local Gateway, then start the static profile. Set `PAYMENTS_WIDGET_CHAIN_CONFIG` to the JSON configuration used by the Gateway when testing signing. The build includes only public chain profile versions, token addresses, token symbols and decimal precision, Permit2 addresses and relayer addresses in the widget. The Compose default mounts the resulting `apps/payments-widget/dist` directory. Set `PAYMENTS_WIDGET_ARTIFACT_DIR` to serve another compatible artifact.

```sh
PAYMENTS_PUBLIC_GATEWAY=http://127.0.0.1:4407 pnpm --filter @mpc/payments-widget build
docker compose -f docker/docker-compose.payments.yml --profile payments-static up
```

The Nginx service only mounts those files read-only. The CI artifact carries no database credentials, signing keys or integration API keys. The workflow creates an artifact and leaves publishing to the hosting deployment.

## Staged rollout recovery

Staging pauses new orders even for unchanged methods. If deployment stops after staging, including cancellation or a failed signing check, keep admission paused. A service rollback alone does not restore the database or secret versions.

1. Check the target environment, ECS task revisions, secret versions and stack events. Wait for any CloudFormation rollback to finish.
2. Fix the failed deployment or revert the release on the permitted deployment branch and restore its compatible environment inputs. Keep the encryption key and all profiles required by outstanding payments. If the previous release cannot read the migrated schema or outstanding profiles, roll forward.
3. Run the full Deploy Registry Payments workflow for the same target with deployment enabled. It stages a replacement fingerprint, deploys the services and widget, checks the signer, then promotes that exact rollout. Never delete deployment pauses by hand or promote an unverified revision.
4. Confirm promotion, check that deployment pauses cleared and verify checkout from a test integration. Keep any independent operator and new-method pauses in place until their checks pass.

## Chain access boundary

Before advancing a published chain profile version, pause the chain's published payment methods and keep them paused until the Gateway and Relayer are healthy on the new configuration. Publish new payment methods in a separate deployment. The migration stages each newly configured method on an existing installation in `payment_method_rollout_pauses`. After the Gateway, Relayer signing readiness and the widget are verified, the Payments database administrator can remove its row to admit new orders. This keeps orders from reaching a version that the running Relayer cannot process during a rollout or rollback.

To rotate the relayer wallet, pause every published payment method on the affected chains. Keep receipt processing up and let open payments expire or settle before updating the signing key. Publish a higher profile version on each affected chain with the replacement address, and keep the original profiles for settlement and refund history. Update the MegaFuel policy, fund the replacement wallet for RPC fallback, and deploy with the replacement signer key. The migration rejects rotation while a method is accepting new orders or an order still requires the original signing address. Resume a test integration first to verify the rollout, then resume the remaining payment methods. The deployment uses one signer wallet per environment, so its latest profiles must use the same wallet.

A Payments database administrator can pause new signatures for a chain by inserting its ID into `payments_signing_pauses`. Delete that row to resume signing. Gateway and Relayer application credentials cannot modify this control. Receipt reconciliation continues for transactions already submitted. To stop new orders for one integration, chain and token, insert that tuple into `payment_method_pauses`. The pause applies to all Gateway instances that use the payments database, while existing orders and refunds continue. Delete the pause to resume taking new orders if the method is still configured.

The Gateway authenticates requests and reads and writes PostgreSQL. It queues allowance and refund preparation checks in `checkout_chain_checks` and returns results recorded by the Relayer. The Relayer performs chain reads, payment submission and receipt reconciliation. The browser wallet supplies the connected address and network, switches networks when requested, and signs or submits the Gateway's chain-bound transaction request. The widget does not need its own chain RPC for allowance.

Use the deployment migration runner for managed installations, including upgrades. It records applied files in `payments_admin.migrations`. Do not apply the baseline manually or rerun it on an existing database. Set the null `services[].apiKey` in the example to a random service credential before starting the apps. For optional return links, register a service’s HTTPS origin in `integration_return_origins`, then pass `return_url` when creating a payment checkout session. For a fresh Compose volume PostgreSQL initializes the schema from `db/001-baseline.sql` once.

## Signing and scope

For a public chain, the Payments deploy workflow copies the `PAYMENTS_SIGNER_PRIVATE_KEY` GitHub Environment Secret to the signer-only Secrets Manager secret. ECS injects that secret into the Relayer container only. The Relayer verifies the configured wallet address before signing, and the Gateway has no access to the signing credentials. The isolated local chain 31337 uses the test-only `PAYMENTS_LOCAL_SIGNING_KEY` path.

Configure a dedicated MegaFuel policy for the exact Permit2 call and fund the relayer for direct RPC fallback. Keep the metadata and static configuration free of production credentials. Use separate configuration and transaction keys per public environment.

The local test exercises real PostgreSQL and Anvil using bytecode read from BSC testnet, local disposable keys, and test balances. See `test/local-flow.integration.mjs` for the required fixture and connection variables. Set `PAYMENTS_REOWN_PROJECT_ID` in the widget CI build to open the Reown AppKit wallet picker. It supports browser wallets and the WalletConnect QR/deep-link flow. Use a dedicated Reown project and allow the widget origin. A real phone needs to reach the widget and gateway through configured origins. The injected-browser flow remains available when no project ID is configured. Reown is configured initially for BSC mainnet and testnet.

For an isolated, manually operated BSC testnet checkout, the worker can use a disposable chain-97 key when both `PAYMENTS_ENABLE_TESTNET_SIGNER=1` and `PAYMENTS_TESTNET_SIGNING_KEY` are set. Use separate test credentials and a funded test-only relayer. Never place a seed phrase or signer key in the widget, configuration JSON, or logs. Chain 56 requires the deployed Relayer signing credentials. Verify actual mobile handoff, production IAM and live MegaFuel policy separately.

## Registry backend integration

`@mpc/payments-core/client` provides a server-side client for creating and reading payments, opening the widget, and starting refunds. Pass the backend-generated `order_id`, required `chain_id`, and token and recipient addresses when creating a payment. Use one stable idempotency key per logical write. The service credential stays on the integrating backend. For separate privileges, provision distinct integration credentials via `credentials: [{ apiKey, scopes }]`. The available scopes are `payments:read`, `payments:write`, `refunds:read`, `refunds:write`, and `refunds:checkout`. An existing integration configured with a single `apiKey` retains full access during migration.

`verifyPaymentsEvent` verifies the HMAC, timestamp and event ID from the raw webhook body. The consuming application still needs to deduplicate the event ID and match the payment, chain, token and amount against its stored order before granting a feature. Pass the configured integration ID as `integrationId` when verifying current events. New refund events include `confirmed_refund_amount` in base units, serialized across confirmations for the same payment. Deliveries and retries can arrive out of order. Before updating a stored cumulative refund total, reconcile it against the latest payment state from `GET /v1/payments/{payment_id}`.


Direct fallback reserves the maximum signed gas cost before signing. The default UTC daily caps are 0.01 native gas token per chain and 0.002 per integration, configurable through the `dailyDirectGasBudget` and `dailyIntegrationGasBudget` chain profile fields in base units. Reservations count against each UTC day when a transaction is signed. The Relayer uses a restricted signing database credential and a separate envelope key secret. The Gateway admits at most 12 live verified payment attempts per chain and relayer wallet. It pauses new authorizations while settlement is blocked by an expired, reserved nonce. An expired payment with a possible broadcast keeps its nonce until the Relayer observes a finalized receipt or a finalized account nonce above it. If the nonce remains pending, the Relayer emits `expired_payment_nonce_pending` with the payment, chain and nonce. The operator responsible for the relayer wallet can use the existing deployment signing key in the approved signing environment to authorize a zero-value self-transfer at that same nonce with the network-required replacement fee. Confirm the original broadcast did not pay and the cancellation is finalized before resuming the flow. Keep a record of the payment ID, chain, nonce and cancellation hash. The worker consumes the finalized evidence automatically. The automatic search covers the last 4,096 finalized blocks. An ambiguous transfer or unavailable history keeps the payment in reconciliation for operator review.

Refund preparation requires an EOA proof scoped to the specific checkout. A delivered refund moves to `recovery_required` after five minutes and retains its amount reservation. A clean preparation with no delivery or candidate resets to `requested` after 20 minutes, clearing its nonce reservation. To finish, prove control of the source wallet and sign the association with the specific transaction hash. The gateway delivers a prepared refund only once across checkout sessions. If the wallet never produced a transaction hash, reconcile the reserved nonce before starting another refund. The merchant can register the hash of a finalized self-transfer at that nonce as cancellation evidence. The worker verifies that no refund transfer occurred before releasing the reservation. After 30 minutes the worker checks unresolved candidates at a slower rate. It retires a hash only after the RPC reports that both its transaction and receipt are absent. A retired hash can be registered again with wallet proof. A finalized transaction can release the reservation after the wallet explicitly associates its hash, the reserved nonce is settled and the scan finds no conflicting payout. The worker retains the reservation when the evidence is incomplete. If a wallet response is lost during submission, the widget retains that uncertainty across reloads in the same browser. Recover the transaction hash from wallet history and register it before attempting another transfer.

### Database login bootstrap

When either login is missing, the migration administrator needs TEMP on the `postgres` database. Connect to `postgres` as that administrator before rollout and confirm this query returns true.

```sql
SELECT has_database_privilege(current_user, 'postgres', 'TEMP');
```

Audit classes apply in order. `all, -role` excludes role statements. A later `role` or `all` enables them again and blocks bootstrap.

| Identity and scope | Authority and live state | Decision |
| --- | --- | --- |
| Existing runtime or signer login | Migration administrator reads current role attributes and memberships | Reject unexpected privileges. Keep credentials unchanged and verify each TLS login before migrating the schema. |
| Missing fixed Payments login | Migration administrator checks session audit classes before staging a verifier | Reject role auditing or unknown audit classes. Otherwise send one verifier over binary COPY into a transaction-local temporary table. |
| Failed role creation | Both logins share the role transaction | Roll back newly created roles and temporary data. Retry against live state without changing logging settings. |
