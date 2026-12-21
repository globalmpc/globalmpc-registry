import { CreTriggerError, type createCreTrigger } from "./cre-trigger.js";
import { createHash, randomUUID } from "node:crypto";
import type postgres from "postgres";
import {
  confirmationsOf,
  InvalidChainHeader,
  trackTransaction,
  type Observation,
  type TransactionState,
} from "./anchor-state.js";
import { createRedactor } from "./redact-urls.js";

export interface ChainClient {
  headBlockNumber(): Promise<number>;
  canonicalBlockHash(height: number): Promise<string>;
  finalizedBlock(tag: "finalized", receiptHeight: number): Promise<{
    number: number; hash: string; parentHash: string; conflict?: boolean;
  }>;
  anchoredBatch(batchId: string, contractAddress: string, onCommitment?: () => void): Promise<AnchoredBatch | null>;
  canMoveCreBatch?(batchId: string, receiver: string): Promise<boolean>;
  observe(txHash: string): Promise<Observation | { kind: "removed" } | { kind: "disputed" }
    | { kind: "mined"; blockNumber: number; blockHash: string }>;
}

export interface AnchoredBatch {
  readonly root: string;
  readonly manifestHash?: string;
  readonly recordCount?: number;
  readonly schemaVersion?: string;
  /** null when a completed search found no `RootSubmitted` log within the lookback range. */
  readonly txHash: string | null;
}

export interface SubmitterConfig {
  readonly chainId: number;
  readonly contractAddress: string;
  readonly confirmationDepth: number;
  readonly maxAttempts: number;
  readonly dropTimeoutMs: number;
  /**
   * How long to watch for reorgs after confirmation. Stored with each confirmation as its deadline
   * (`reorg_watch_until`); past the deadline the row leaves the watch set. A raise also extends
   * rows still inside their watch (`extendReorgWatch`); a cut never shortens one.
   */
  readonly reorgWatchMs: number;
  /** Minimum interval before rechecking the same transaction. */
  readonly recheckIntervalMs: number;
  readonly finalityTag: "finalized";
  /**
   * How long a row whose chain search failed stays unclaimed before it is searched again
   * (`ANCHOR_CHAIN_SEARCH_RETRY_MS`). The failing row steps aside meanwhile, so later rows on the
   * chain are not held behind it, and a public endpoint is not asked the whole search every poll.
   */
  readonly chainSearchRetryMs: number;
  /**
   * How long chain searches for one row may keep failing, from the first failure, before the row
   * goes to `reconciliation_required` with `chain_search_unavailable`
   * (`ANCHOR_CHAIN_SEARCH_GIVE_UP_MS`). A provider that can never finish the search — a smaller
   * `eth_getLogs` range limit, pruned history, a lasting rate limit — then reaches a person.
   */
  readonly chainSearchGiveUpMs: number;
  /**
   * The RPC endpoint. Used only to mask it out of stored errors — hosted endpoints carry the API
   * key in the URL, and stored errors are served by the API.
   */
  readonly rpcUrl?: string;
  /**
   * Masks `rpcUrl` and `safeServiceUrl` out of error text: the process's one redactor for them,
   * built once from the configuration (`createRedactor`). Without it one is built per error.
   */
  readonly redact?: (text: string) => string;
}

/**
 * Error text safe to store in `last_error` and log: URLs masked, then capped at 500 characters.
 * Masking comes first so the cap cannot cut a URL into a piece the pattern no longer matches.
 */
function errorText(config: SubmitterConfig, prefix: string | null, error: unknown): string {
  const redact = config.redact ?? createRedactor([config.rpcUrl]);
  const text = redact(String(error));
  return (prefix ? `${prefix}: ${text}` : text).slice(0, 500);
}

export type Log = (record: Record<string, unknown>) => void;

interface PendingRow {
  readonly id: string;
  readonly batch_id: string | null;
  readonly state: TransactionState;
  readonly tx_hash: string | null;
  readonly block_number: string | null;
  readonly block_hash: string | null;
  readonly attempts: number;
  readonly cre_send_ready: boolean;
  readonly cre_retry_requested: boolean;
  readonly last_error?: string | null;
  readonly submitted_at: Date | null;
  readonly external_batch_id: string | null;
  readonly merkle_root: string | null;
  readonly manifest_hash: string | null;
  readonly schema_version: string | null;
  readonly record_count: number | null;
  /** The contract recorded with `tx_hash` (0101); NULL on rows recorded before that, or unsent. */
  readonly contract_address: string | null;
  /** When the current run of failed chain searches began (0102); NULL while none is failing. */
  readonly chain_search_failed_since: Date | null;
}

/**
 * The contract a hashed row's transaction is judged against: the one recorded with its hash.
 *
 * Keep tracking in-flight and confirmed transactions at their original Receiver after rotation.
 * Fall back to the configured Receiver only for rows without a recorded address.
 */
function trackedContractOf(row: PendingRow, config: SubmitterConfig): string {
  return (row.contract_address ?? config.contractAddress).toLowerCase();
}

/**
 * Whether a confirmed row `t` is still rechecked for reorgs, or has a chain search still to retry
 * — the two readers of that set differ only in which watch they assume.
 *
 * The stored deadline (`reorg_watch_until`, 0103) is what every worker can read: set on
 * confirmation, lengthened when a worker with a longer watch runs `extendReorgWatch`, never
 * shortened.
 *
 * - `claim`, for this chain's own worker: the stored deadline, or its own `ANCHOR_REORG_WATCH_MS`
 *   from confirmation if that is later — `GREATEST(reorg_watch_until, confirmed_at + watch)`. A
 *   raised watch takes effect for this worker at once, even before (or without) the extension
 *   catching the stored deadlines up; a lowered one never cuts a stored deadline short. Rows with
 *   no stored deadline (confirmed before 0103) get the watch alone.
 * - `report`, for a worker on another chain (`otherChainsInFlight`): that chain's worker's watch is
 *   unknown here, so only the stored deadline counts, and rows without one get `watchMs` — a
 *   conservative floor the caller picks.
 *
 * An unresolved chain search outlasts the watch either way: its persisted retry/give-up schedule
 * must finish, even if the watch elapsed while the RPC was unavailable.
 *
 * Written as an OR of plain ranges, not with `GREATEST`, so each arm matches a partial index
 * (0104) and neither caller scans every confirmed row ever kept.
 */
function stillRechecked(
  sql: postgres.Sql | postgres.TransactionSql,
  watchMs: number,
  reader: "claim" | "report",
): postgres.PendingQuery<postgres.Row[]> {
  const since = sql`now() - ${`${watchMs} milliseconds`}::interval`;
  return sql`(
    t.reorg_watch_until > now()
    OR ${reader === "claim" ? sql`t.confirmed_at > ${since}` : sql`(t.reorg_watch_until IS NULL AND t.confirmed_at > ${since})`}
    OR t.chain_search_failed_since IS NOT NULL
    OR t.retry_after IS NOT NULL
  )`;
}

/**
 * Bounds on one `extendReorgWatch` run. It is housekeeping run beside the loop, so it gives up
 * rather than wait: on a table lock (a migration building an index, say) after `lock_timeout`, and
 * on anything else after `statement_timeout`. The next run retries.
 */
const EXTEND_LOCK_TIMEOUT = "1s";
const EXTEND_STATEMENT_TIMEOUT = "10s";

/**
 * Brings this chain's stored reorg-watch deadlines up to `reorgWatchMs` for the rows this worker
 * rechecks under it — confirmed within the watch — and returns how many it changed. Run before
 * the worker's first step and then periodically.
 *
 * This worker's own claim already rechecks those rows under its own watch (`stillRechecked`), so
 * the extension is for whoever reads the stored deadline: a worker on another chain counting this
 * chain's work (`otherChainsInFlight`). During a rolling deploy a replica still on a shorter watch
 * keeps confirming rows with its shorter deadline, and the next run here lengthens them.
 *
 * Only ever lengthened: a lowered setting keeps the longer deadline already promised, since
 * stopping early could miss a reorg. A row confirmed longer ago than the watch is not revived.
 * Rows with no stored deadline are left without one; readers apply their own fallback.
 *
 * Rows another worker holds — a replica tracking one through slow RPC calls — are skipped, not
 * waited for (`SKIP LOCKED`); the next run extends them. The outer conditions repeat the inner
 * ones on the row as locked, so a deadline is still never shortened.
 *
 * `confirmed_at` is unchanged, so the 0103 trigger leaves the new deadline in place. The range on
 * `confirmed_at` reads only recently confirmed rows (0104).
 */
export async function extendReorgWatch(
  sql: postgres.Sql,
  chainId: number,
  reorgWatchMs: number,
): Promise<number> {
  const watch = `${reorgWatchMs} milliseconds`;
  return sql.begin(async (tx) => {
    await tx.unsafe(
      `SET LOCAL lock_timeout = '${EXTEND_LOCK_TIMEOUT}'; SET LOCAL statement_timeout = '${EXTEND_STATEMENT_TIMEOUT}'`,
    );
    const result = await tx`
      UPDATE chain.transactions t
      SET reorg_watch_until = t.confirmed_at + ${watch}::interval
      WHERE t.id IN (
          SELECT t.id FROM chain.transactions t
          WHERE t.chain_id = ${chainId}
            AND t.state = 'confirmed'
            AND t.confirmed_at > now() - ${watch}::interval
            AND t.reorg_watch_until < t.confirmed_at + ${watch}::interval
          FOR NO KEY UPDATE SKIP LOCKED
        )
        AND t.state = 'confirmed'
        AND t.confirmed_at > now() - ${watch}::interval
        AND t.reorg_watch_until < t.confirmed_at + ${watch}::interval
    `;
    return result.count;
  });
}

// Compare across chains. Receipt watches continue independently for every submitted hash.
function latestAttempt(sql: postgres.Sql | postgres.TransactionSql) {
  return sql`NOT EXISTS (
    SELECT 1 FROM chain.transactions newer
    WHERE newer.batch_id = t.batch_id AND (newer.created_at, newer.id) > (t.created_at, t.id)
  )`;
}

export function currentCreated(sql: postgres.Sql | postgres.TransactionSql) {
  return sql`t.state = 'created' AND ${latestAttempt(sql)}`;
}

/**
 * Locks one transaction to process.
 *
 * `SKIP LOCKED` skips rows another worker holds. Without locking, two workers submit the same
 * batch and spend gas twice.
 *
 * **Confirmed rows must not starve pending ones.** `confirmed` is also watched for reorgs, but
 * picking strictly oldest-first keeps re-picking confirmed rows and later `created` rows never
 * get submitted. Rows needing progress come first; confirmed rows are taken only once their
 * recheck interval has passed.
 *
 * Watching is not forever either. Some time after confirmation the chance of a reorg is
 * effectively gone, so the row leaves the set — otherwise the loop slows as confirmed rows pile up.
 * How long is `stillRechecked`'s, written beside `otherChainsInFlight`'s reading of the same set
 * so the two differ only where they must.
 */
async function claimPending(
  tx: postgres.TransactionSql,
  chainId: number,
  reorgWatchMs: number,
  recheckIntervalMs: number,
  allowCreated: boolean,
): Promise<PendingRow | undefined> {
  const [row] = await tx<PendingRow[]>`
    SELECT t.id, t.batch_id, t.state, t.tx_hash,
           t.block_number, t.block_hash, t.attempts, t.submitted_at, t.last_error, t.cre_retry_requested,
           (t.cre_next_attempt_at IS NULL OR t.cre_next_attempt_at <= now()) AS cre_send_ready,
           b.batch_id AS external_batch_id, b.merkle_root, b.manifest_hash,
           b.schema_version, b.record_count, t.contract_address, t.chain_search_failed_since
    FROM chain.transactions t
    LEFT JOIN chain.anchor_batches b ON b.id = t.batch_id
    -- Pick only this chain's transactions. Without the filter a worker on one chain looks up
    -- another chain's transactions on its own RPC and judges them "not found".
    WHERE t.chain_id = ${chainId}
      -- A row whose chain search failed waits out its retry delay. Picked oldest-first, it would
      -- otherwise be claimed again on every pass and hold back every row behind it.
      AND (t.retry_after IS NULL OR t.retry_after <= now())
      AND (
        (${currentCreated(tx)} AND (
          (${allowCreated} AND (t.cre_next_attempt_at IS NULL OR t.cre_next_attempt_at <= now()))
          OR ((t.attempts > 0 OR t.cre_retry_requested OR t.chain_search_failed_since IS NOT NULL)
              AND t.updated_at <= now() - ${recheckIntervalMs}::double precision * interval '1 millisecond')
        ))
        OR t.state IN ('submitted', 'included')
        OR (
          t.state = 'confirmed'
          AND ${stillRechecked(tx, reorgWatchMs, "claim")}
          AND t.updated_at < now() - ${`${Math.round(recheckIntervalMs / 1000)} seconds`}::interval
        )
      )
    -- CRE rotates after every check so waiting attempts cannot starve newer sends or receipt checks.
    ORDER BY t.updated_at, t.created_at, t.id
    FOR NO KEY UPDATE OF t SKIP LOCKED
    LIMIT 1
  `;
  return row;
}

export interface StepResult {
  readonly handled: boolean;
  readonly transactionId?: string;
  readonly from?: TransactionState;
  readonly to?: TransactionState;
  readonly reason?: string;
  /**
   * Back off while the trigger or chain is pending.
   */
  readonly waiting?: boolean;
}

/**
 * Whether the loop should sleep before the next step.
 *
 * Poll immediately only when the previous step made progress.
 */
export function shouldBackOff(result: StepResult): boolean {
  return !result.handled || result.waiting === true;
}
async function reconcileCreReceiverCutover(
  tx: postgres.TransactionSql,
  chain: ChainClient,
  config: SubmitterConfig,
  log: Log,
  row: PendingRow,
  batchId: string,
  reservedReceiver: string,
): Promise<StepResult | null> {
  if (!row.cre_retry_requested) return requireReconciliation(tx, log, row, "cre_receiver_changed");
  let canMove: boolean | undefined;
  try {
    canMove = await chain.canMoveCreBatch?.(batchId, reservedReceiver);
  } catch (error) {
    return recordFailedSearch(tx, config, log, row, "cre_receiver_cutover_check_failed", error);
  }
  if (!canMove) return requireReconciliation(tx, log, row, "cre_receiver_cutover_unverified");
  return reconcileBeforeSend(tx, chain, config, log, row);
}

function readCreBatch(row: PendingRow) {
  const { external_batch_id: batchId, merkle_root: root, manifest_hash: manifestHash, record_count: recordCount } = row;
  const schemaVersion = Number(row.schema_version);
  if (!batchId || !root || !manifestHash || !recordCount || !Number.isInteger(schemaVersion)
    || schemaVersion < 1 || schemaVersion > 0xffffffff) {
    return undefined;
  }
  return { batchId, root, manifestHash, recordCount, schemaVersion };
}

/**
 * Reconcile before sending. Reserve the bounded HTTP attempt and its lookup credential together,
 * then release the row before calling CRE. Receipts and finality use the normal tracking path.
 */
export async function stepCreOnce(
  sql: postgres.Sql,
  chain: ChainClient,
  config: SubmitterConfig,
  log: Log,
  prepareTrigger: () => Promise<ReturnType<typeof createCreTrigger> | undefined>,
): Promise<StepResult> {
  const [queue] = await sql<{ ready: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM chain.transactions t
      WHERE t.chain_id = ${config.chainId} AND ${currentCreated(sql)}
        AND (retry_after IS NULL OR retry_after <= now())
        AND (cre_next_attempt_at IS NULL OR cre_next_attempt_at <= now())
    ) AS ready
  `;
  const trigger = queue?.ready ? await prepareTrigger().catch(() => {
    log({ level: "warn", msg: "anchor.cre.binding_unavailable" });
    return undefined;
  }) : undefined;
  const step = await sql.begin(async (tx) => {
    const row = await claimPending(tx, config.chainId, config.reorgWatchMs, config.recheckIntervalMs, trigger !== undefined);
    if (!row) return { result: { handled: false } };
    if (row.state !== "created") return { result: await trackPending(tx, chain, config, log, row) };
    const batch = readCreBatch(row);
    if (!batch) return { result: await requireReconciliation(tx, log, row, "invalid_cre_batch") };
    const reservedReceiver = trackedContractOf(row, config);
    const reconciled = await reconcileBeforeSend(tx, chain, config, log, row, reservedReceiver);
    if (reconciled) return { result: reconciled };
    if (!row.cre_send_ready) {
      await tx`UPDATE chain.transactions SET updated_at = now() WHERE id = ${row.id}`;
      return { result: { handled: true, waiting: true } };
    }
    if (reservedReceiver !== config.contractAddress.toLowerCase()) {
      const cutover = await reconcileCreReceiverCutover(tx, chain, config, log, row, batch.batchId, reservedReceiver);
      if (cutover) return { result: cutover };
    }
    if (row.attempts >= config.maxAttempts) {
      const rejection = row.last_error?.startsWith("cre_gateway_rejected:") ? row.last_error : undefined;
      const reason = rejection ? "cre_gateway_rejected" : "cre_trigger_attempts_exhausted";
      return { result: await requireReconciliation(tx, log, row, reason, rejection ?? reason) };
    }
    if (!trigger) {
      await tx`
        UPDATE chain.transactions
        SET retry_after = now() + ${config.recheckIntervalMs}::double precision * interval '1 millisecond',
            updated_at = now()
        WHERE id = ${row.id}
      `;
      return { result: { handled: true, waiting: true } };
    }

    const lookupToken = trigger.issueLookupToken();
    const lookupHash = createHash("sha256").update(lookupToken).digest("hex");
    // A DON can read near the end of the lookup window and sign a report valid for up to an hour.
    const lookupWindowMs = 10 * 60_000;
    const reportWindowMs = 60 * 60_000;
    const retryDelayMs = Math.max(config.dropTimeoutMs, lookupWindowMs + reportWindowMs);
    await tx`
      UPDATE chain.transactions
      SET attempts = attempts + 1, cre_next_attempt_at = now() + ${retryDelayMs}::double precision * interval '1 millisecond',
          cre_lookup_hash = ${lookupHash}, cre_lookup_until = now() + ${lookupWindowMs}::double precision * interval '1 millisecond',
          contract_address = ${config.contractAddress.toLowerCase()}, cre_retry_requested = false,
          last_error = NULL, updated_at = now()
      WHERE id = ${row.id}
    `;
    return {
      result: { handled: true, transactionId: row.id, from: "created", to: "created", waiting: true } satisfies StepResult,
      batch,
      lookupToken,
      lookupHash,
    };
  });
  if (step.batch && trigger) {
    const { workflowId, workflowEpoch } = trigger;
    try {
      const executionId = await trigger.send(step.batch, step.lookupToken);
      log({ level: "info", msg: "anchor.cre.accepted", transactionId: step.result.transactionId, workflowId, workflowEpoch, executionId });
    } catch (error) {
      const reason = error instanceof CreTriggerError ? error.reason : "unexpected_failure";
      // A gateway or intermediary 5xx can follow forwarding. Preserve the reservation for that outcome.
      const definitelyRejected = /^http_status:(400|401|403|404|405|413|415|422|429)$/.test(reason);
      if (definitelyRejected) {
        await sql`
          UPDATE chain.transactions
          SET cre_lookup_hash = NULL, cre_lookup_until = NULL, last_error = ${`cre_gateway_rejected:${reason}`},
              cre_next_attempt_at = now() + ${config.dropTimeoutMs}::double precision * interval '1 millisecond',
              updated_at = now()
          WHERE id = ${step.result.transactionId} AND state = 'created' AND cre_lookup_hash = ${step.lookupHash}
        `;
      }
      log({ level: "warn", msg: definitelyRejected ? "anchor.cre.rejected" : "anchor.cre.delivery_unknown",
        transactionId: step.result.transactionId, workflowId, workflowEpoch, reason });
    }
  }
  return step.result;
}

function matchingCommitment(batch: AnchoredBatch, row: PendingRow): boolean {
  return batch.manifestHash === row.manifest_hash && batch.recordCount === row.record_count
    && (!batch.txHash || batch.schemaVersion === row.schema_version);
}

async function reconcileBeforeSend(
  tx: postgres.TransactionSql,
  chain: ChainClient,
  config: SubmitterConfig,
  log: Log,
  row: PendingRow,
  receiver = config.contractAddress.toLowerCase(),
): Promise<StepResult | null> {
  let anchored: AnchoredBatch | null;
  let observed = row;
  try {
    anchored = await chain.anchoredBatch(row.external_batch_id!, receiver, () => {
      // getBatch precedes the fallible event search. Preserve its evidence on timeout.
      observed = { ...row, contract_address: receiver };
    });
  } catch (error) {
    // Without an answer the worker must not send. The row waits and is asked again later, until
    // the search has failed for too long.
    return recordFailedSearch(tx, config, log, observed, "reconciliation_check_failed", error);
  }
  if (!anchored) {
    // During the reservation this is the complete check. Once due, the
    // cutover must also verify the pause and the replacement Receiver.
    if (!row.cre_send_ready || receiver === config.contractAddress.toLowerCase()) await clearFailedSearch(tx, row);
    return null;
  }
  await clearFailedSearch(tx, row);

  // A retry must revisit the Receiver that returned the commitment, even after rotation.
  observed = { ...row, contract_address: receiver };
  if (anchored.root !== row.merkle_root) {
    return requireReconciliation(tx, log, observed, "batch_on_chain_with_different_root");
  }
  if (!matchingCommitment(anchored, row)) {
    return requireReconciliation(tx, log, observed, "batch_on_chain_with_different_commitment");
  }
  if (!anchored.txHash) {
    return requireReconciliation(tx, log, observed, "batch_on_chain_transaction_unknown");
  }

  await tx`
    UPDATE chain.transactions
    SET state = 'submitted', tx_hash = ${anchored.txHash},
        contract_address = ${receiver},
        submitted_at = now(), gas_used = NULL, effective_gas_price = NULL,
        last_error = 'reconciled_from_chain', cre_retry_requested = false, updated_at = now()
    WHERE id = ${row.id}
  `;
  log({ level: "warn", msg: "anchor.reconciled", transactionId: row.id, txHash: anchored.txHash });
  return {
    handled: true,
    transactionId: row.id,
    from: row.state,
    to: "submitted",
    reason: "reconciled_from_chain",
  };
}

async function requireReconciliation(
  tx: postgres.TransactionSql,
  log: Log,
  row: PendingRow,
  reason: string,
  lastError: string = reason,
): Promise<StepResult> {
  // The search schedule ends here: a person decides, and a resubmission starts with none.
  await tx`
    UPDATE chain.transactions
    SET state = 'reconciliation_required', last_error = ${lastError}, cre_retry_requested = false,
        contract_address = ${row.contract_address},
        block_number = NULL, block_hash = NULL,
        confirmed_at = NULL, reorg_watch_until = NULL, confirmations = 0,
        chain_search_failed_since = NULL, retry_after = NULL, updated_at = now()
    WHERE id = ${row.id}
  `;
  log({ level: "warn", msg: "anchor.reconciliation_required", transactionId: row.id, reason });
  return { handled: true, transactionId: row.id, from: row.state, to: "reconciliation_required", reason };
}

/**
 * A chain search for this row failed: a failed read, a refused range, or a node behind the batch.
 * None of them is proof of absence, so the row keeps its state and is not claimed again for
 * `chainSearchRetryMs`. Once searches have kept failing for `chainSearchGiveUpMs` since the first,
 * the row goes to a person: a provider that cannot finish the search would otherwise leave it
 * waiting forever, never counted as an attempt and never raising `anchor.needs_attention`.
 */
async function recordFailedSearch(
  tx: postgres.TransactionSql,
  config: SubmitterConfig,
  log: Log,
  row: PendingRow,
  reason: string,
  error: unknown,
): Promise<StepResult> {
  const message = errorText(config, reason, error);
  // Timed on the database clock, like every other interval the claim compares.
  const [schedule] = await tx<{ give_up: boolean }[]>`
    UPDATE chain.transactions
    SET contract_address = ${row.contract_address},
        last_error = CASE WHEN state = 'created' AND starts_with(last_error, 'cre_gateway_rejected:')
                          THEN last_error ELSE ${message} END,
        chain_search_failed_since = COALESCE(chain_search_failed_since, now()),
        retry_after = now() + ${`${config.chainSearchRetryMs} milliseconds`}::interval,
        updated_at = now()
    WHERE id = ${row.id}
    RETURNING chain_search_failed_since
      <= now() - ${`${config.chainSearchGiveUpMs} milliseconds`}::interval AS give_up
  `;
  if (schedule?.give_up) {
    const exhausted = row.state === "created" && row.attempts >= config.maxAttempts &&
      row.last_error?.startsWith("cre_gateway_rejected:");
    return requireReconciliation(
      tx,
      log,
      row,
      "chain_search_unavailable",
      errorText(config, exhausted ? `${row.last_error}: chain_search_unavailable` : "chain_search_unavailable", error),
    );
  }
  log({ level: "warn", msg: "anchor.chain_search.failed", transactionId: row.id, reason, error: message });
  return {
    handled: true,
    transactionId: row.id,
    from: row.state,
    to: row.state,
    reason,
    waiting: true,
  };
}

/** A chain search for this row answered: the failure run, if any, is over. */
async function clearFailedSearch(tx: postgres.TransactionSql, row: PendingRow): Promise<void> {
  await tx`
    UPDATE chain.transactions SET chain_search_failed_since = NULL,
      -- Keep one final check eligible across RPC outages and restarts. The claim
      -- still applies its normal recheck interval even when this retry is due.
      retry_after = CASE WHEN state = 'confirmed' AND reorg_watch_until > now() THEN now() END
    WHERE id = ${row.id} AND (state = 'confirmed' OR chain_search_failed_since IS NOT NULL OR retry_after IS NOT NULL)
  `;
}

/**
 * A receipt that did not store the batch, for a batch that is on chain anyway.
 *
 * A competing delivery can commit the batch first. Follow the transaction that stored it.
 */
async function followAnchoringTransaction(
  tx: postgres.TransactionSql,
  chain: ChainClient,
  config: SubmitterConfig,
  log: Log,
  row: PendingRow,
  reason: "duplicate_send_reverted" | "anchored_by_another_transaction",
): Promise<StepResult | null> {
  if (!row.external_batch_id) return null;
  // The contract this row's transaction was sent to. A duplicate reverted there because that
  // contract already held the batch; another contract's copy would be a different anchor.
  const contract = trackedContractOf(row, config);
  let anchored: AnchoredBatch | null;
  try {
    anchored = await chain.anchoredBatch(row.external_batch_id, contract);
  } catch (error) {
    // Without an answer a duplicate cannot be told from a real revert, nor a receipt without the
    // root from a batch stored by another transaction. Keep the state and ask again later.
    return recordFailedSearch(
      tx,
      config,
      log,
      row,
      reason === "duplicate_send_reverted" ? "duplicate_check_failed" : "anchored_elsewhere_check_failed",
      error,
    );
  }
  // A successful replacement lookup ends the search episode.
  await clearFailedSearch(tx, row);
  if (!anchored?.txHash || anchored.root !== row.merkle_root || anchored.txHash === row.tx_hash) {
    return null;
  }
  if (!matchingCommitment(anchored, row)) {
    return requireReconciliation(tx, log, row, "batch_on_chain_with_different_commitment");
  }

  // The contract the hash was found on is recorded with it, in the same UPDATE: a public proof
  // names the pair, and it must not pair this hash with another contract.
  await tx`
    UPDATE chain.transactions
    SET state = 'submitted', tx_hash = ${anchored.txHash},
        contract_address = ${contract}, submitted_at = now(),
        gas_used = NULL, effective_gas_price = NULL,
        block_number = NULL, block_hash = NULL, confirmations = 0, confirmed_at = NULL,
        reorg_watch_until = NULL, last_error = ${reason}, updated_at = now()
    WHERE id = ${row.id}
  `;
  await clearFailedSearch(tx, row);
  log({
    level: "warn",
    msg: reason === "duplicate_send_reverted" ? "anchor.duplicate_reverted" : "anchor.anchored_elsewhere",
    transactionId: row.id,
    // The transaction that did not store the batch; the row now follows `txHash`.
    previousTxHash: row.tx_hash,
    txHash: anchored.txHash,
  });
  return {
    handled: true,
    transactionId: row.id,
    from: row.state,
    to: "submitted",
    reason,
  };
}
/**
 * Whether this receipt carries `contract`'s `RootSubmitted` for the entire frozen commitment. The
 * same event from any other address stores nothing on the contract the row names.
 */
function storedRoot(
  observation: Extract<Observation, { kind: "receipt" }>,
  contract: string,
  row: PendingRow,
): boolean {
  const events = observation.rootSubmissions.filter(log =>
    log.contract === contract && log.batchId === row.external_batch_id?.toLowerCase());
  return events.length > 0 && events.every(
    (log) =>
      log.root === row.merkle_root?.toLowerCase() &&
      log.manifestHash === row.manifest_hash?.toLowerCase() &&
      log.recordCount === row.record_count &&
      log.schemaVersion === row.schema_version,
  );
}

type Receipt = Extract<Observation, { kind: "receipt" }>;
type Location = Pick<Receipt, "blockNumber" | "blockHash">;

// For canonical blocks, equal heights and equal hashes must imply one another.
function conflictsWith(header: { number: number; hash: string | null; parentHash: string | null }, location: Location) {
  return (header.hash !== null && (header.number === location.blockNumber) !== (header.hash === location.blockHash)) ||
    (header.parentHash !== null && (header.number - 1 === location.blockNumber) !== (header.parentHash === location.blockHash));
}

async function sampleHeights(chain: ChainClient, config: SubmitterConfig, receipt: Location) {
  const [head, finalized] = await Promise.allSettled([
    chain.headBlockNumber().then(height => {
      // Both the normal and partial-evidence paths persist PostgreSQL INTEGER counts.
      if (confirmationsOf(receipt.blockNumber, height) > 2_147_483_647) {
        throw new InvalidChainHeader("Confirmation count exceeds the database range");
      }
      return height;
    }),
    chain.finalizedBlock(config.finalityTag, receipt.blockNumber),
  ]);
  const header = finalized.status === "fulfilled" ? finalized.value : null;
  // Partial fields may disprove a confirmation. Only a complete header may grant one.
  const evidence = header ?? (finalized.status === "rejected" && finalized.reason instanceof InvalidChainHeader
    ? finalized.reason.partial : undefined);
  const ahead = head.status === "fulfilled" && (receipt.blockNumber > head.value || (header && header.number > head.value));
  const conflict = header?.conflict || (evidence && conflictsWith(evidence, receipt));
  return {
    conflict,
    evidence,
    header,
    belowReceipt: evidence !== undefined && evidence.number < receipt.blockNumber,
    head: head.status === "fulfilled" ? head.value : null,
    finalized: ahead ? null : header?.number ?? null,
    invalid: [head, finalized].find(read => read.status === "rejected" && read.reason instanceof InvalidChainHeader),
    error: ahead ? new Error("Receipt or finalized height exceeds head") : [head, finalized].find(read => read.status === "rejected")?.reason,
  };
}

// Either height can disprove confirmation. Both must be available to grant it.
async function applyPartialEvidence(
  tx: postgres.TransactionSql,
  row: PendingRow,
  receipt: Location,
  heights: Awaited<ReturnType<typeof sampleHeights>>,
  depth: number,
  retry: StepResult,
): Promise<StepResult> {
  if (retry.to !== "confirmed") return retry;
  const count = heights.head === null ? null : confirmationsOf(receipt.blockNumber, heights.head);
  const insufficientDepth = count !== null && count < depth;
  if (!insufficientDepth && !heights.belowReceipt) return retry;

  // Keep the receipt and the retry schedule. A height shortfall alone does not prove a reorg.
  await tx`
    UPDATE chain.transactions
    SET state = 'included', confirmations = ${count ?? 0}, confirmed_at = NULL, reorg_watch_until = NULL
    WHERE id = ${row.id}
  `;
  return { ...retry, to: "included" };
}

async function trackPending(
  tx: postgres.TransactionSql,
  chain: ChainClient,
  config: SubmitterConfig,
  log: Log,
  row: PendingRow,
): Promise<StepResult> {
  if (!row.tx_hash) {
    await fail(tx, row.id, "TX_HASH_MISSING");
    return { handled: true, transactionId: row.id, from: row.state, to: "failed" };
  }

  const tracked = row.state === "included" || row.state === "confirmed";
  let verifiedOriginalHeightHash: string | undefined;
  let canonicalReceipt: Location | undefined;
  let observedHeights: Awaited<ReturnType<typeof sampleHeights>> | undefined;
  let observation: Awaited<ReturnType<ChainClient["observe"]>>;
  try {
    observation = await chain.observe(row.tx_hash);
  } catch (error) {
    return retryMissingReceipt("observation_failed", error);
  }

  async function retryMissingReceipt(reason: string, error: unknown): Promise<StepResult> {
    if (!tracked || !row.block_number || !row.block_hash) {
      return recordFailedSearch(tx, config, log, row, reason, error);
    }
    const location = { blockNumber: Number(row.block_number), blockHash: row.block_hash };
    const heights = await sampleHeights(chain, config, location);
    observedHeights = heights;
    const hash = await chain.canonicalBlockHash(location.blockNumber).catch(() => null);
    if (hash && hash !== location.blockHash) return revoke("receipt_block_conflict", hash);
    if (heights.conflict) return revoke("finalized_block_conflict", hash ?? undefined);
    const retry = await recordFailedSearch(tx, config, log, row, reason, error);
    return applyPartialEvidence(tx, row, location, heights, config.confirmationDepth, retry);
  }

  function contradictsDisplacement(height: number, original: string, newBlockHash: string) {
    const observedFinality = observedHeights?.evidence;
    const reused = (hash: string) => hash === newBlockHash || hash === original;
    if (canonicalReceipt && canonicalReceipt.blockNumber !== height &&
        (reused(canonicalReceipt.blockHash) ||
         (observedFinality && conflictsWith(observedFinality, canonicalReceipt)))) return true;
    if (observedFinality && (observedFinality.hash === original || observedFinality.parentHash === original ||
        conflictsWith(observedFinality, { blockNumber: height, blockHash: newBlockHash }))) return true;
    if ((observation?.kind === "receipt" || observation?.kind === "mined") && observation.blockNumber !== height &&
        reused(observation.blockHash)) return true;
    return false;
  }

  async function recordDisplacement(knownHash = verifiedOriginalHeightHash) {
    if (observedHeights?.header?.conflict) return;
    if (row.block_number && row.block_hash) {
      const newBlockHash = knownHash ??
        await chain.canonicalBlockHash(Number(row.block_number)).catch(() => null);
      if (!newBlockHash || newBlockHash === row.block_hash) return;
      if (contradictsDisplacement(Number(row.block_number), row.block_hash, newBlockHash)) return;
      // An overturned confirmation is kept, never deleted. Even if resubmission restores the same
      // result, the fact that it flipped once is itself evidence for judging reliability.
      await tx`
        INSERT INTO chain.reorg_events (
          id, transaction_id, previous_block_number,
          previous_block_hash, detected_state
        ) VALUES (
          ${randomUUID()}, ${row.id}, ${row.block_number},
          ${row.block_hash}, ${row.state}
        )
      `;
      log({
        level: "warn",
        msg: "anchor.reorg.detected",
        transactionId: row.id,
        previousBlockHash: row.block_hash,
        newBlockHash,
      });
    }
  }

  function checkIncompleteObservation(observation: Exclude<Awaited<ReturnType<ChainClient["observe"]>>, Observation>) {
    if (observation.kind === "mined") {
      if (tracked && (Number(row.block_number) !== observation.blockNumber || row.block_hash !== observation.blockHash)) {
        return revoke("inconsistent_receipt");
      }
      return retryMissingReceipt("receipt_unavailable", new Error("Mined transaction without receipt"));
    }
    if (observation.kind === "disputed") {
      if (tracked) return revoke("inconsistent_receipt");
      return recordFailedSearch(tx, config, log, row, "inconsistent_receipt", new Error("Inconsistent receipt"));
    }
    if (tracked) return revoke("removed_receipt_log");
    return recordFailedSearch(tx, config, log, row, "removed_log", new Error("Removed receipt log"));
  }

  let headBlockNumber = 0;
  let finalizedBlockNumber: number | null = null;
  const moved = tracked && observation.kind === "receipt" && row.block_hash !== observation.blockHash;

  // Disputed evidence revokes a proof. Only a different canonical hash at
  // the original height establishes that the recorded block was displaced.
  async function revoke(reason: string, knownOriginalHeightHash?: string): Promise<StepResult> {
    await recordDisplacement(knownOriginalHeightHash);
    return requireReconciliation(tx, log, row, reason);
  }

  async function checkCanonicalBlock(receipt: Receipt): Promise<StepResult | undefined> {
    let hash: string;
    try {
      hash = await chain.canonicalBlockHash(receipt.blockNumber);
      canonicalReceipt = { blockNumber: receipt.blockNumber, blockHash: hash };
    } catch (error) {
      if (moved) return revoke("receipt_block_changed");
      return recordFailedSearch(tx, config, log, row, "canonical_block_read_failed", error);
    }
    if (hash !== receipt.blockHash) {
      if (tracked) return revoke("receipt_block_conflict", Number(row.block_number) === receipt.blockNumber ? hash : undefined);
      return recordFailedSearch(tx, config, log, row, "receipt_block_conflict", new Error("Noncanonical receipt"));
    }
    if (moved) {
      verifiedOriginalHeightHash = Number(row.block_number) === receipt.blockNumber
        ? hash
        : await chain.canonicalBlockHash(Number(row.block_number)).catch(() => undefined);
      if (!verifiedOriginalHeightHash || verifiedOriginalHeightHash === row.block_hash ||
          (Number(row.block_number) !== receipt.blockNumber && verifiedOriginalHeightHash === hash)) {
        return requireReconciliation(tx, log, row, "unverified_receipt_move");
      }
    }
    return undefined;
  }

  async function verifyReceiptBlock(receipt: Receipt, heights: Awaited<ReturnType<typeof sampleHeights>> | null) {
    if (heights?.conflict) {
      if (tracked) return revoke("finalized_block_conflict");
      return recordFailedSearch(tx, config, log, row, "finalized_block_conflict", new Error("Conflicting finalized header"));
    }
    const conflict = await checkCanonicalBlock(receipt);
    if (conflict) {
      return heights ? applyPartialEvidence(tx, row, receipt, heights, config.confirmationDepth, conflict) : conflict;
    }
    if (moved && heights?.header && verifiedOriginalHeightHash) {
      if (heights.header.hash === row.block_hash || heights.header.parentHash === row.block_hash ||
          conflictsWith(heights.header, { blockNumber: Number(row.block_number), blockHash: verifiedOriginalHeightHash })) {
        return requireReconciliation(tx, log, row, "inconsistent_original_block");
      }
    }
    return undefined;
  }

  async function applyReceiptHeights(receipt: Receipt, heights: Awaited<ReturnType<typeof sampleHeights>>) {
    if (heights.head === null || heights.finalized === null) {
      if (moved) return revoke("receipt_block_changed");
      const retry = heights.invalid?.status === "rejected"
        ? await recordFailedSearch(tx, config, log, row, "invalid_chain_header", heights.invalid.reason)
        : await recordFailedSearch(tx, config, log, row, "finality_read_failed", heights.error);
      return applyPartialEvidence(tx, row, receipt, heights, config.confirmationDepth, retry);
    }
    headBlockNumber = heights.head;
    finalizedBlockNumber = heights.finalized;
    return undefined;
  }

  function withdrawalReason(receipt: Receipt, delivered: boolean, missingGas: boolean) {
    if (!tracked) return;
    if (!moved && Number(row.block_number) !== receipt.blockNumber) return "inconsistent_receipt";
    if (!delivered) return receipt.status === "reverted" ? "receipt_reverted" : "receipt_without_root_submitted";
    if (moved && missingGas) return "receipt_block_changed";
  }

  async function processReceipt(receipt: Receipt): Promise<StepResult | undefined> {
    const reverted = receipt.status === "reverted";
    const delivered = !reverted && storedRoot(receipt, trackedContractOf(row, config), row);
    const missingGas = receipt.gasUsed === null || receipt.effectiveGasPrice === null;
    const reason = withdrawalReason(receipt, delivered, missingGas);
    if (reason) return revoke(reason);

    // Sample heights only for a possible confirmation, then check for a fork switch.
    const heights = delivered ? await sampleHeights(chain, config, receipt) : null;
    observedHeights = heights ?? undefined;
    const conflict = await verifyReceiptBlock(receipt, heights);
    if (conflict) return conflict;
    if (missingGas) {
      const retry = await recordFailedSearch(tx, config, log, row, "invalid_receipt_gas", new Error("Invalid receipt gas fields"));
      return heights ? applyPartialEvidence(tx, row, receipt, heights, config.confirmationDepth, retry) : retry;
    }
    await tx`
      UPDATE chain.transactions
      SET gas_used = ${receipt.gasUsed.toString()},
          effective_gas_price = ${receipt.effectiveGasPrice.toString()}
      WHERE id = ${row.id}
    `;
    await tx`
      INSERT INTO chain.gas_spend (
        chain_id, tx_hash, transaction_id, gas_used, effective_gas_price, l1_fee
      ) VALUES (
        ${config.chainId}, ${row.tx_hash}, ${row.id},
        ${receipt.gasUsed.toString()}, ${receipt.effectiveGasPrice.toString()},
        ${receipt.l1Fee.toString()}
      )
      ON CONFLICT (chain_id, tx_hash) DO NOTHING
    `;
    if (heights) return applyReceiptHeights(receipt, heights);
    // An unsuccessful receipt needs a competing commitment check even during a finality outage.
    const followed = await followAnchoringTransaction(tx, chain, config, log, row,
      reverted ? "duplicate_send_reverted" : "anchored_by_another_transaction");
    if (followed) return followed;
    if (!reverted) return requireReconciliation(tx, log, row, "receipt_without_root_submitted");
    return undefined;
  }

  async function inspectObservation(current: Awaited<ReturnType<ChainClient["observe"]>>): Promise<StepResult | Observation> {
    if (current.kind === "mined" || current.kind === "disputed" || current.kind === "removed") {
      return checkIncompleteObservation(current);
    }
    if (tracked && current.kind === "pending") {
      verifiedOriginalHeightHash = await chain.canonicalBlockHash(Number(row.block_number)).catch(() => undefined);
      if (!verifiedOriginalHeightHash || verifiedOriginalHeightHash === row.block_hash) {
        return requireReconciliation(tx, log, row, "unverified_receipt_move");
      }
    }

    if (current.kind === "receipt") {
      const receiptResult = await processReceipt(current);
      if (receiptResult) return receiptResult;
    }

    // CRE adopts a mined event hash. Even the first RPC miss needs a bounded receipt search.
    if (!tracked && current.kind === "unknown") {
      return recordFailedSearch(tx, config, log, row, "receipt_unavailable", new Error("Unknown Receiver transaction"));
    }
    return current;
  }

  const checked = await inspectObservation(observation);
  if ("handled" in checked) return checked;
  const elapsedSinceSubmitMs = row.submitted_at ? Date.now() - row.submitted_at.getTime() : 0;
  const result = trackTransaction({
    state: row.state,
    recordedBlockNumber: row.block_number ? Number(row.block_number) : null,
    recordedBlockHash: row.block_hash,
    observation: checked,
    headBlockNumber,
    confirmationDepth: config.confirmationDepth,
    finalizedBlockNumber,
    elapsedSinceSubmitMs,
    dropTimeoutMs: config.dropTimeoutMs,
  });

  return finishTracking();

  async function finishTracking() {
    const persisted = await persistObservation();
    // An incomplete observation followed by a mempool response is still unresolved.
    // Persist withdrawal first if the transaction just returned to the mempool.
    if (observation.kind !== "receipt" && result.nextState === "submitted" &&
        (tracked || row.chain_search_failed_since || !row.submitted_at ||
          elapsedSinceSubmitMs >= config.dropTimeoutMs)) {
      const retry = await recordFailedSearch(tx, config, log, { ...row, state: "submitted" },
        "receipt_unavailable", new Error("Waiting for a verifiable receipt"));
      return { ...retry, from: row.state };
    }
    return persisted;
  }

  async function persistObservation(): Promise<StepResult> {
    if (result.reorged) await recordDisplacement();

    if (result.nextState === row.state && result.blockHash === row.block_hash) {
      // Stamp the check time even when nothing changed. Otherwise the same row is re-picked
      // immediately and pending rows behind it never progress.
      await tx`
        UPDATE chain.transactions SET confirmations = ${result.confirmations},
          last_error = CASE WHEN ${observation.kind === "receipt"} THEN NULL ELSE last_error END,
          updated_at = now()
        WHERE id = ${row.id}
      `;
      // Completed tracking clears any finality retry schedule as well as the search episode.
      if (observation.kind === "receipt") await clearFailedSearch(tx, row);
      return {
        handled: true,
        transactionId: row.id,
        from: row.state,
        to: row.state,
        reason: result.reason,
        // A pending transaction is picked again at once; without a back-off the loop polls the
        // node as fast as it answers. Confirmed rows are already spaced by `recheckIntervalMs`.
        waiting: row.state !== "confirmed",
      };
    }

    await tx`
      UPDATE chain.transactions
      SET state = ${result.nextState},
          last_error = ${["reverted", "dropped", "reconciliation_required"].includes(result.nextState) ? result.reason : null},
          block_number = ${result.blockNumber},
          block_hash = ${result.blockHash},
          confirmations = ${result.confirmations},
          confirmed_at = ${result.nextState === "confirmed" ? tx`now()` : null},
          -- Stored so a worker on another chain can tell when this one stops watching (0103).
          -- A re-confirmation at a new block lands here too and restarts the watch.
          reorg_watch_until = ${
            result.nextState === "confirmed"
              ? tx`now() + ${`${config.reorgWatchMs} milliseconds`}::interval`
              : null
          },
          updated_at = now()
      WHERE id = ${row.id}
    `;

    // A resolved receipt or a terminal/manual-decision transition ends this search episode.
    // Clear only after its state update succeeds; failed finality reads must keep eligibility.
    if (observation.kind === "receipt" || result.nextState === "reconciliation_required" || result.nextState === "dropped") {
      await clearFailedSearch(tx, row);
    }

    log({
      level: "info",
      msg: "anchor.state.changed",
      transactionId: row.id,
      from: row.state,
      to: result.nextState,
      confirmations: result.confirmations,
      reason: result.reason,
    });

    return {
      handled: true,
      transactionId: row.id,
      from: row.state,
      to: result.nextState,
      reason: result.reason,
    };
  }
}

async function fail(
  tx: postgres.TransactionSql,
  id: string,
  reason: string,
): Promise<void> {
  await tx`
    UPDATE chain.transactions
    SET state = 'failed', last_error = ${reason},
        chain_search_failed_since = NULL, retry_after = NULL, updated_at = now()
    WHERE id = ${id}
  `;
}

/**
 * The least reorg watch assumed for another chain's confirmed rows that carry no stored deadline
 * (`reorg_watch_until`, 0103): rows confirmed by a worker from before it was stored. That worker's
 * `ANCHOR_REORG_WATCH_MS` is unknown here, so count conservatively: over-warning only delays the
 * drain, while under-warning could stop that chain's worker inside its watch.
 */
export const OTHER_CHAIN_MIN_REORG_WATCH_MS = 24 * 60 * 60 * 1000;
export async function otherChainsInFlight(
  sql: postgres.Sql,
  chainId: number,
  reorgWatchMs: number,
): Promise<
  readonly { readonly chainId: number; readonly inFlight: number; }[]
> {
  const fallbackWatchMs = Math.max(reorgWatchMs, OTHER_CHAIN_MIN_REORG_WATCH_MS);
  const rows = await sql<{ chain_id: number; in_flight: string }[]>`
      SELECT t.chain_id, count(*) AS in_flight
      FROM chain.transactions t
      WHERE t.chain_id <> ${chainId}
        AND (
          -- Two arms, not one IN list: each matches its own partial index (0012, 0104).
          t.state IN ('submitted', 'included') OR (${currentCreated(sql)})
          OR (t.state = 'confirmed' AND ${stillRechecked(sql, fallbackWatchMs, "report")})
        )
      GROUP BY t.chain_id
    ORDER BY chain_id
  `;
  return rows.map((row) => ({
    chainId: Number(row.chain_id),
    inFlight: Number(row.in_flight),
  }));
}

/** Stats on in-flight transactions. For observability only; never used for decisions. */
export async function chainBacklog(
  sql: postgres.Sql,
  chainId: number,
): Promise<{
  readonly pending: number;
  readonly submitted: number;
  readonly confirmed: number;
  readonly needsAttention: number;
}> {
  const [row] = await sql<
    {
      pending: string;
      submitted: string;
      confirmed: string;
      needs_attention: string;
    }[]
  >`
    SELECT
      count(*) FILTER (WHERE ${currentCreated(sql)}) AS pending,
      count(*) FILTER (WHERE state IN ('submitted', 'included')) AS submitted,
      count(*) FILTER (WHERE state = 'confirmed') AS confirmed,
      count(*) FILTER (WHERE state IN ('failed', 'reverted', 'dropped', 'reconciliation_required')
        AND ${latestAttempt(sql)})
        AS needs_attention
    FROM chain.transactions t
    WHERE chain_id = ${chainId}
  `;

  return {
    pending: Number(row?.pending ?? 0),
    submitted: Number(row?.submitted ?? 0),
    confirmed: Number(row?.confirmed ?? 0),
    needsAttention: Number(row?.needs_attention ?? 0),
  };
}
