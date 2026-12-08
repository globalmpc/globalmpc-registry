import { createSafeClient } from "../src/safe-client.js";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import postgres from "postgres";
import { runMigrations } from "@mpc/db";
import {
  chainBacklog,
  extendReorgWatch,
  processChainMoves,
  registerAnchorContract,
  otherChainsInFlight,
  inFlightSends,
  shouldBackOff,
  spentTodayWei,
  stepOnce,
  stepCreOnce,
  type ChainClient,
  feeCeilingOf,
  type FeeQuote,
  type PreparedSend,
  type SafeProposer,
  type SendRootInput,
  type SubmitterConfig,
} from "../src/anchor-submitter.js";
import type { Observation } from "../src/anchor-state.js";

const describeDb = process.env["DATABASE_URL"] ? describe : describe.skip;

/**
  * anchor submission integration test.
 *
  * Swaps in a ChainClient double to control chain responses. A real node cannot reproduce a reorg
  * or mempool drop — and the cases that cannot be reproduced are exactly the ones this code must
  * handle.
 */

const CHAIN_ID = 31337;
const ROOT = `0x${"11".repeat(32)}`;
const MANIFEST = `0x${"22".repeat(32)}`;
const TX_HASH = `0x${"44".repeat(32)}`;
const TX_HASH_2 = `0x${"55".repeat(32)}`;
const SIGNER = `0x${"5a".repeat(20)}`;
const BLOCK_A = `0x${"aa".repeat(32)}`;
const BLOCK_B = `0x${"bb".repeat(32)}`;

const config: SubmitterConfig = {
  chainId: CHAIN_ID,
  contractAddress: `0x${"cc".repeat(20)}`,
  confirmationDepth: 3,
  feeCapWei: 100_000_000_000n,
  maxAttempts: 3,
  dropTimeoutMs: 60_000,
  eoaAllowedChainIds: [CHAIN_ID],
  safeAddress: null,
  // Tests must re-check immediately. With an interval, stage transitions go unobserved.
  reorgWatchMs: 60 * 60 * 1000,
  recheckIntervalMs: 0,
  // Most cases are unrelated to the daily cap. Only cases that test the cap itself lower it.
  dailySpendCapWei: 10n ** 18n,
  // Equal to GAS_USED, so one send's most at the 1 gwei quote equals one receipt's cost.
  gasLimit: 100_000n,
  finalityTag: "none",
  // Retried at once unless a case tests the delay; given up only by cases that test it.
  chainSearchRetryMs: 0,
  chainSearchGiveUpMs: 60 * 60 * 1000,
};

const PRIORITY_FEE = 1_000_000n;

/** Gas cost of one receipt = 100_000 × 1 gwei = 1e14 wei. */
const GAS_USED = 100_000n;
const GAS_PRICE = 1_000_000_000n;
const RECEIPT_COST_WEI = GAS_USED * GAS_PRICE;

/** The case's batch id. Set per case; a successful receipt stores this batch unless told otherwise. */
let caseBatchId = "";

const receipt = (
  blockNumber: number,
  blockHash: string,
  status: "success" | "reverted" = "success",
  extra: {
    l1Fee?: bigint;
    rootSubmissions?: { batchId: string; root: string; contract?: string }[];
    /** The contract that emitted the default RootSubmitted. Default: the configured one. */
    contract?: string;
  } = {},
): Observation => ({
  kind: "receipt",
  status,
  blockNumber,
  blockHash,
  gasUsed: GAS_USED,
  effectiveGasPrice: GAS_PRICE,
  l1Fee: extra.l1Fee ?? 0n,
  // A reverted call emits nothing; a successful submitRoot emits RootSubmitted for its batch.
  rootSubmissions: (
    extra.rootSubmissions ?? (status === "success" ? [{ batchId: caseBatchId, root: ROOT }] : [])
  ).map((log) => ({ contract: extra.contract ?? config.contractAddress, ...log })),
});

interface PlanNode {
  readonly "Node Type": string;
  readonly "Relation Name"?: string;
  readonly "Index Name"?: string;
  readonly Plans?: readonly PlanNode[];
}

function flatten(node: PlanNode): PlanNode[] {
  return [node, ...(node.Plans ?? []).flatMap(flatten)];
}

class FakeChain implements ChainClient {
  head = 100;
  fee = 1_000_000_000n;
  observation: Observation = { kind: "pending" };
  submitError: Error | null = null;
  submitted: unknown[] = [];
  encoded: unknown[] = [];
  /** What `getBatch` and the RootSubmitted log say about the batch. null = not on chain. */
  anchored: { root: string; txHash: string | null } | null = null;
  signerPending = false;
  signerPendingError: Error | null = null;
  async signerHasPendingTransactions(): Promise<boolean> {
    if (this.signerPendingError) throw this.signerPendingError;
    return this.signerPending;
  }
  /** Addresses without code. Every other address has some. */
  withoutCode = new Set<string>();
  codeError: Error | null = null;
  codeAsked: string[] = [];
  async hasCode(address: string): Promise<boolean> {
    this.codeAsked.push(address.toLowerCase());
    if (this.codeError) throw this.codeError;
    return !this.withoutCode.has(address.toLowerCase());
  }
  /** When set, only this contract holds `anchored`; every other contract holds nothing. */
  anchoredOn: string | null = null;
  /** The contract each `anchoredBatch` call asked. */
  anchoredAsked: string[] = [];
  /** This contract's `getBatch` reverts; the others answer. */
  anchoredFailOn: string | null = null;
  /** Set to make the chain read fail, as a node restart or rate limit would. */
  anchoredError: Error | null = null;

  async anchoredBatch(
    _batchId: string,
    contractAddress: string,
  ): Promise<{ root: string; txHash: string | null } | null> {
    this.anchoredAsked.push(contractAddress.toLowerCase());
    if (this.anchoredError) throw this.anchoredError;
    // As viem does: `getBatch` on an address without code returns no data, which fails to decode.
    if (this.withoutCode.has(contractAddress.toLowerCase())) throw new Error('returned no data ("0x")');
    if (this.anchoredFailOn === contractAddress.toLowerCase()) throw new Error("execution reverted");
    if (this.anchoredOn !== null && this.anchoredOn !== contractAddress.toLowerCase()) return null;
    return this.anchored;
  }

  async headBlockNumber(): Promise<number> {
    return this.head;
  }

  /** What the node reports for the finality tag. null: the read fails. */
  finalized: number | null = 0;
  finalizedTags: string[] = [];

  async finalizedBlockNumber(tag: string): Promise<number> {
    this.finalizedTags.push(tag);
    if (this.finalized === null) throw new Error("tag not supported");
    return this.finalized;
  }

  /** The L1 data fee reserved per send. Error: the oracle read fails. */
  l1Fee: bigint | Error = 0n;
  l1FeeInputs: SendRootInput[] = [];

  async l1FeeBound(input: SendRootInput): Promise<bigint> {
    this.l1FeeInputs.push(input);
    if (this.l1Fee instanceof Error) throw this.l1Fee;
    return this.l1Fee;
  }

  /** Overrides the default EIP-1559 quote built from `fee`. */
  quote: FeeQuote | null = null;

  /** Set to make the fee quote or the transaction lookup fail. */
  feeError: Error | null = null;
  observeError: Error | null = null;

  async estimateFees(): Promise<FeeQuote> {
    if (this.feeError) throw this.feeError;
    return this.quote ?? { type: "eip1559", maxFeePerGas: this.fee, maxPriorityFeePerGas: PRIORITY_FEE };
  }

  /** Hashes handed out by successive sends. Empty: every send is TX_HASH. */
  hashes: string[] = [];
  /** Nonce the next send is signed with. */
  nextNonce = 0;
  /** Signer's nonce at the block `confirmationDepth` deep: every nonce below it is taken. */
  confirmedNonceValue = 0;
  confirmedNonceError: Error | null = null;
  confirmedNonceAt: number[] = [];
  blockGasLimitValue = 30_000_000n;

  async prepareSubmitRoot(input: SendRootInput): Promise<PreparedSend> {
    const txHash = this.hashes.shift() ?? TX_HASH;
    const nonce = this.nextNonce;
    return {
      txHash,
      from: SIGNER,
      nonce,
      gasLimit: input.gasLimit,
      maxFeePerGas: feeCeilingOf(input.fees),
      raw: { input },
    };
  }

  async broadcast(prepared: PreparedSend): Promise<string> {
    if (this.submitError) {
      // Signing alone does not consume the nonce; neither does a rejected broadcast.
      throw this.submitError;
    }
    this.nextNonce = prepared.nonce + 1;
    this.submitted.push((prepared.raw as { input: unknown }).input);
    return prepared.txHash;
  }

  async confirmedNonce(_address: string, blockNumber: number): Promise<number> {
    this.confirmedNonceAt.push(blockNumber);
    if (this.confirmedNonceError) throw this.confirmedNonceError;
    return this.confirmedNonceValue;
  }

  blockGasLimitError: Error | null = null;

  async blockGasLimit(): Promise<bigint> {
    if (this.blockGasLimitError) throw this.blockGasLimitError;
    return this.blockGasLimitValue;
  }

  encodeSubmitRoot(input: { batchId: string }): { calldata: string; calldataHash: string } {
    this.encoded.push(input);
    return { calldata: "0xdeadbeef", calldataHash: `0x${"ee".repeat(32)}` };
  }

  async observe(): Promise<Observation> {
    if (this.observeError) throw this.observeError;
    return this.observation;
  }
}

describeDb("anchor submission and finality", () => {
  let sql: postgres.Sql;
  let administrator: postgres.Sql;
  let databaseUrl: string;
  const databaseName = `anchor_submitter_${randomUUID().replaceAll("-", "")}`;
  let databaseCreated = false;
  let batchRowId: string;
  let transactionId: string;
  /** batch_id is globally UNIQUE. Create a new one per case. */
  let batchExternalId: string;
  let chain: FakeChain;
  const logs: Record<string, unknown>[] = [];
  const log = (record: Record<string, unknown>) => {
    logs.push(record);
  };

  beforeAll(async () => {
    // Drain reports and chain moves intentionally range over every project/chain. Other API
    // suites retain 97 fixtures, so this suite owns a database rather than relying on order
    // or deleting another suite's transactions. The configured CI PostgreSQL owner has CREATEDB.
    administrator = postgres(process.env["DATABASE_URL"]!, { onnotice: () => {}, prepare: false });
    await administrator`CREATE DATABASE ${administrator(databaseName)}`;
    databaseCreated = true;
    const url = new URL(process.env["DATABASE_URL"]!);
    url.pathname = `/${databaseName}`;
    databaseUrl = url.href;
    sql = postgres(databaseUrl, { onnotice: () => {}, prepare: false });
    await runMigrations(sql);
  });

  afterAll(async () => {
    try { await sql?.end(); }
    finally {
      try {
        if (databaseCreated) await administrator`DROP DATABASE ${administrator(databaseName)} WITH (FORCE)`;
      } finally { await administrator?.end(); }
    }
  });

  beforeEach(async () => {
    chain = new FakeChain();
    logs.length = 0;

    // Create new fixtures every time. If the worker picks up an earlier case's transaction, there is
    // no telling which case changed what.
    // reorg_events references transactions. The application has no delete path (append-only);
    // only tests clean up, as superuser.
    await sql`DELETE FROM chain.reorg_events`;
    await sql`DELETE FROM chain.gas_spend`;
    await sql`DELETE FROM chain.anchor_sends`;
    // Only this isolated owner fixture cleans append-only execution history between cases.
    await sql.begin(async (tx) => {
      await tx`ALTER TABLE chain.safe_execution_history DISABLE TRIGGER safe_execution_history_no_delete`;
      await tx`DELETE FROM chain.safe_execution_history`;
      await tx`ALTER TABLE chain.safe_execution_history ENABLE TRIGGER safe_execution_history_no_delete`;
    });
    await sql`DELETE FROM chain.anchor_proposals`;
    await sql`DELETE FROM chain.transactions WHERE chain_id = ${CHAIN_ID}`;

    batchRowId = randomUUID();
    batchExternalId = `0x${batchRowId.replace(/-/g, "").repeat(2)}`;
    caseBatchId = batchExternalId;
    await sql`
      INSERT INTO chain.anchor_batches (
        id, batch_id, merkle_root, manifest_hash,
        manifest_object_key, schema_version, record_count
      ) VALUES (
        ${batchRowId}, ${batchExternalId}, ${ROOT}, ${MANIFEST},
        'manifests/test.json', '1', 2
      )
    `;

    transactionId = randomUUID();
    await sql`
      INSERT INTO chain.transactions (id, batch_id, intent_key, chain_id, state)
      VALUES (
        ${transactionId}, ${batchRowId},
        ${`anchor:${batchExternalId}`}, ${CHAIN_ID}, 'created'
      )
    `;
  });

  it("rotates an older CRE delivery check behind a newer send-ready batch", async () => {
    const olderId = randomUUID();
    const olderBatchId = randomUUID();
    const olderBatchHash = `0x${olderBatchId.replaceAll("-", "").repeat(2)}`;
    await sql`
      INSERT INTO chain.anchor_batches (
        id, batch_id, merkle_root, manifest_hash, manifest_object_key, schema_version, record_count
      ) VALUES (${olderBatchId}, ${olderBatchHash}, ${ROOT}, ${MANIFEST}, 'manifests/older.json', '1', 2)
    `;
    await sql`
      INSERT INTO chain.transactions (
        id, batch_id, intent_key, chain_id, state, attempts, created_at, updated_at, cre_next_attempt_at
      ) VALUES (
        ${olderId}, ${olderBatchId}, ${`anchor:${olderBatchHash}`}, ${CHAIN_ID}, 'created', 1,
        now() - interval '1 minute', now() - interval '1 minute', now() + interval '10 minutes'
      )
    `;

    const sent: string[] = [];
    const prepareTrigger = async () => ({
      issueLookupToken: () => "r".repeat(43),
      send: async (batch: { batchId: string }) => {
        sent.push(batch.batchId);
        return TX_HASH;
      },
      workflowId: "test-workflow",
      workflowEpoch: "1",
    });
    // Rechecks stay eligible immediately in this fixture, so ordering alone must rotate.
    await stepCreOnce(sql, chain, config, log, prepareTrigger);
    expect(sent).toEqual([]);
    await stepCreOnce(sql, chain, config, log, prepareTrigger);
    expect(sent).toEqual([batchExternalId]);
  });

  it.each([
    { lookup: "found", state: "submitted", reason: "reconciled_from_chain" },
    { lookup: "absent", state: "reconciliation_required", reason: "cre_receiver_changed" },
    { lookup: "failed", state: "created", reason: "reconciliation_check_failed" },
    { lookup: "in flight", state: "created", reason: null },
  ])("keeps a CRE batch on its previous Receiver when the lookup is $lookup", async ({ lookup, state, reason }) => {
    const previousReceiver = `0x${"bb".repeat(20)}`;
    await sql`
      UPDATE chain.transactions
      SET contract_address = ${previousReceiver}, attempts = 1,
          cre_next_attempt_at = CASE WHEN ${lookup === "in flight"} THEN now() + interval '10 minutes' ELSE now() END
      WHERE id = ${transactionId}
    `;
    const originalCommitment = { root: ROOT, txHash: TX_HASH, manifestHash: MANIFEST, recordCount: 2, schemaVersion: "1" };
    chain.anchoredOn = previousReceiver;
    if (lookup === "found") chain.anchored = originalCommitment;
    if (lookup === "failed") chain.anchoredFailOn = previousReceiver;

    const prepareTrigger = async () => ({
      issueLookupToken: () => { throw new Error("A new Receiver must not get a lookup token"); },
      send: async () => { throw new Error("A new Receiver must not receive this batch"); },
      workflowId: "replacement-workflow",
      workflowEpoch: "1",
    });
    const result = await stepCreOnce(sql, chain, config, log, prepareTrigger);
    if (reason) expect(result.reason).toBe(reason);
    expect(chain.anchoredAsked).toEqual([previousReceiver]);
    const [row] = await sql`
      SELECT state, contract_address, tx_hash, attempts FROM chain.transactions WHERE id = ${transactionId}
    `;
    expect(row).toMatchObject({
      state, contract_address: previousReceiver, tx_hash: lookup === "found" ? TX_HASH : null, attempts: 1,
    });
  });

  it.each([false, true, "transient RPC failure"] as const)("requires finalized cutover evidence for a manual CRE retry (%s)", async (outcome) => {
    const verified = outcome !== false;
    const previousReceiver = `0x${"bb".repeat(20)}`;
    await sql`
      UPDATE chain.transactions SET contract_address = ${previousReceiver},
        cre_retry_requested = true
      WHERE id = ${transactionId}
    `;
    const checked: string[] = [];
    const sent: string[] = [];
    const creChain = Object.assign(chain, { canMoveCreBatch: async (id: string, receiver: string) => {
      expect(id).toBe(batchExternalId);
      checked.push(receiver);
      return verified;
    } });
    const prepare = async () => ({
      issueLookupToken: () => "r".repeat(43),
      send: async (batch: { batchId: string }) => { sent.push(batch.batchId); return TX_HASH; },
      workflowId: "replacement",
      workflowEpoch: "1",
    });
    if (outcome === "transient RPC failure") {
      chain.anchoredError = new Error("RPC temporarily unavailable");
      const failed = await stepCreOnce(sql, creChain, config, log, prepare);
      expect(failed.reason).toBe("reconciliation_check_failed");
      chain.anchoredError = null;
      chain.anchoredAsked.length = 0;
    }
    const result = await stepCreOnce(sql, creChain, config, log, prepare);
    expect(chain.anchoredAsked).toEqual(verified ? [previousReceiver, config.contractAddress] : [previousReceiver]);
    expect(checked).toEqual([previousReceiver]);
    expect(sent).toEqual(verified ? [batchExternalId] : []);
    const [row] = await sql`SELECT state, contract_address FROM chain.transactions WHERE id = ${transactionId}`;
    expect(row).toMatchObject(verified
      ? { state: "created", contract_address: config.contractAddress }
      : { state: "reconciliation_required", contract_address: previousReceiver });
    if (!verified) expect(result.reason).toBe("cre_receiver_cutover_unverified");
  });

  it.each(["finalized cutover check", "replacement lookup"])("keeps the CRE failure window across a failed %s", async (failingRead) => {
    const previousReceiver = `0x${"bb".repeat(20)}`;
    await sql`
      UPDATE chain.transactions
      SET contract_address = ${previousReceiver}, cre_retry_requested = true,
          chain_search_failed_since = now() - interval '2 hours'
      WHERE id = ${transactionId}
    `;
    if (failingRead === "replacement lookup") chain.anchoredFailOn = config.contractAddress;
    const creChain = Object.assign(chain, { canMoveCreBatch: async () => {
      if (failingRead === "finalized cutover check") throw new Error("finalized RPC unavailable");
      return true;
    } });
    const prepareTrigger = async () => ({
      issueLookupToken: () => { throw new Error("A failed cutover must not issue a credential"); },
      send: async () => { throw new Error("A failed cutover must not submit the batch"); },
      workflowId: "replacement",
      workflowEpoch: "1",
    });
    const result = await stepCreOnce(sql, creChain, config, log, prepareTrigger);
    expect(result).toMatchObject({ to: "reconciliation_required", reason: "chain_search_unavailable" });
    const [row] = await sql`SELECT state, contract_address, attempts FROM chain.transactions WHERE id = ${transactionId}`;
    expect(row).toMatchObject({ state: "reconciliation_required", contract_address: previousReceiver, attempts: 0 });
  });

  async function stateOf() {
    const [row] = await sql<
      {
        state: string;
        tx_hash: string | null;
        block_hash: string | null;
        confirmations: number;
        attempts: number;
        last_error: string | null;
        confirmed_at: Date | null;
      }[]
    >`
      SELECT state, tx_hash, block_hash, confirmations, attempts, last_error, confirmed_at
      FROM chain.transactions WHERE id = ${transactionId}
    `;
    return row!;
  }

  const step = () => stepOnce(sql, chain, config, log);

  // Reporting fixtures relocate synthetic rows while preserving state-required hashes.
  async function relocateFixture(chainId: number) {
    await sql.begin(async (tx) => {
      const [row] = await tx`SELECT state, tx_hash FROM chain.transactions WHERE id = ${transactionId} FOR UPDATE`;
      await tx`UPDATE chain.transactions SET state = 'failed', tx_hash = NULL, contract_address = NULL, chain_id = ${chainId} WHERE id = ${transactionId}`;
      await tx`UPDATE chain.transactions SET state = ${row!.state}, tx_hash = ${row!.tx_hash} WHERE id = ${transactionId}`;
    });
  }


  it("submits and confirms with a worker login that does not bypass row security", async () => {
    const login = `anchor_rls_${randomUUID().replaceAll("-", "")}`;
    const password = randomUUID();
    const url = new URL(databaseUrl);
    url.username = login;
    url.password = password;
    await sql.unsafe(`CREATE ROLE "${login}" LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${password}' IN ROLE mpc_worker`);
    const worker = postgres(url.href, { onnotice: () => {}, prepare: false });
    try {
      const [role] = await worker`
        SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user
      `;
      expect(role).toEqual({ rolname: login, rolsuper: false, rolbypassrls: false });
      await sql.begin(async (tx) => {
        await tx`SET LOCAL ROLE mpc_app`;
        expect(await tx`SELECT id FROM chain.transactions WHERE id = ${transactionId}`).toEqual([]);
      });
      await expect(stepOnce(worker, chain, config, log)).resolves.toMatchObject({
        transactionId, from: "created", to: "submitted",
      });
      expect(await stateOf()).toMatchObject({ state: "submitted", tx_hash: TX_HASH });
      chain.observation = receipt(100, BLOCK_A);
      chain.head = 102;
      await stepOnce(worker, chain, config, log);
      expect(await stateOf()).toMatchObject({ state: "confirmed", tx_hash: TX_HASH });
      expect(await sql`
        SELECT event_type FROM core.outbox WHERE aggregate_id = ${batchRowId}
      `).toEqual([{ event_type: "anchor.confirmed" }]);
    } finally {
      await worker.end();
      await sql`DROP ROLE ${sql(login)}`;
    }
  });

  it("submits created and moves it to submitted", async () => {
    const result = await step();

    expect(result.to).toBe("submitted");
    expect(chain.submitted).toEqual([
      {
        batchId: batchExternalId,
        root: ROOT,
        manifestHash: MANIFEST,
        schemaVersion: "1",
        recordCount: 2,
        fees: { type: "eip1559", maxFeePerGas: chain.fee, maxPriorityFeePerGas: PRIORITY_FEE },
        gasLimit: config.gasLimit,
      },
    ]);

    const row = await stateOf();
    expect(row.state).toBe("submitted");
    expect(row.tx_hash).toBe(TX_HASH);
  });

  /** The contract recorded with the row's hash — what public proofs name. */
  async function contractOf() {
    const [row] = await sql<{ contract_address: string | null }[]>`
      SELECT contract_address FROM chain.transactions WHERE id = ${transactionId}
    `;
    return row!.contract_address;
  }

  /** A later contract version: deployed at a new address, the earlier one stays readable. */
  const NEXT_CONTRACT = `0x${"dd".repeat(20)}`;

  it("records the contract it sent to in the same update as the hash", async () => {
    expect(await contractOf()).toBeNull();
    await step();
    expect(await stateOf()).toMatchObject({ state: "submitted", tx_hash: TX_HASH });
    expect(await contractOf()).toBe(config.contractAddress);
  });

  it("is not confirmed when in a block but short of the required depth", async () => {
    await step();
    chain.observation = receipt(100, BLOCK_A);
    chain.head = 101;
    await step();

    const row = await stateOf();
    // 06 §6.8: included is not success. The public proof's included is still false.
    expect(row.state).toBe("included");
    expect(row.confirmed_at).toBeNull();
  });

  it("becomes confirmed once the depth is reached and records the time", async () => {
    await step();
    chain.observation = receipt(100, BLOCK_A);
    chain.head = 102;
    await step();

    const row = await stateOf();
    expect(row.state).toBe("confirmed");
    expect(row.confirmations).toBe(3);
    expect(row.confirmed_at).not.toBeNull();
  });

  it("stores when its reorg watch ends on confirmation, and restarts it on re-confirmation", async () => {
    const watchOf = async () =>
      (
        await sql<{ confirmed_at: Date | null; reorg_watch_until: Date | null }[]>`
          SELECT confirmed_at, reorg_watch_until FROM chain.transactions WHERE id = ${transactionId}
        `
      )[0]!;
    await step();
    chain.observation = receipt(100, BLOCK_A);
    chain.head = 102;
    expect(await step()).toMatchObject({ to: "confirmed" });
    const first = await watchOf();
    // Read by a worker on another chain, which does not know this one's ANCHOR_REORG_WATCH_MS.
    expect(first.reorg_watch_until!.getTime() - first.confirmed_at!.getTime()).toBe(config.reorgWatchMs);

    // A reorg moves it back: no confirmation, no watch deadline.
    chain.observation = receipt(140, BLOCK_B);
    chain.head = 141;
    expect(await step()).toMatchObject({ to: "included" });
    expect(await watchOf()).toEqual({ confirmed_at: null, reorg_watch_until: null });

    // Confirmed again at the new block: the watch runs from this confirmation.
    await sql`SELECT pg_sleep(0.01)`;
    chain.head = 142;
    expect(await step()).toMatchObject({ to: "confirmed" });
    const second = await watchOf();
    expect(second.reorg_watch_until!.getTime() - second.confirmed_at!.getTime()).toBe(config.reorgWatchMs);
    expect(second.reorg_watch_until!.getTime()).toBeGreaterThan(first.reorg_watch_until!.getTime());
  });

  it("reverts finality and records an incident when a reorg is observed", async () => {
    await step();
    chain.observation = receipt(100, BLOCK_A);
    chain.head = 102;
    await step();
    expect((await stateOf()).state).toBe("confirmed");

    // The same transaction appears in a different block — the block we saw is gone.
    chain.observation = receipt(140, BLOCK_B);
    chain.head = 141;
    await step();

    const row = await stateOf();
    expect(row.state).toBe("included");
    expect(row.block_hash).toBe(BLOCK_B);

    const events = await sql`
      SELECT previous_block_hash, detected_state FROM chain.reorg_events
      WHERE transaction_id = ${transactionId}
    `;
    // Never erase the reversal. Even after re-confirmation, the fact that it was reversed remains.
    expect(events).toHaveLength(1);
    expect(events[0]!["previous_block_hash"]).toBe(BLOCK_A);
    expect(events[0]!["detected_state"]).toBe("confirmed");
  });

  it("does not retry a revert", async () => {
    await step();
    chain.observation = receipt(100, BLOCK_A, "reverted");
    chain.head = 130;
    await step();

    expect((await stateOf()).state).toBe("reverted");

    // Not picked up again by later loops.
    const next = await step();
    expect(next.handled).toBe(false);
  });

  it("a submission failure stays created and is retried", async () => {
    chain.submitError = new Error("nonce too low");
    await step();

    const row = await stateOf();
    expect(row.state).toBe("created");
    expect(row.attempts).toBe(1);
    expect(row.last_error).toContain("nonce too low");

    chain.submitError = null;
    await step();
    expect((await stateOf()).state).toBe("submitted");
  });

  it("ends as failed at the retry cap", async () => {
    // Keeps unlimited retries from draining the gas wallet (O1).
    chain.submitError = new Error("insufficient funds");
    await step();
    await step();
    await step();

    expect((await stateOf()).attempts).toBe(3);
    await sql`UPDATE chain.transactions SET chain_search_failed_since = now() - interval '2 hours',
      retry_after = now() WHERE id = ${transactionId}`;

    await step();
    const row = await stateOf();
    expect(row.state).toBe("failed");
    expect(row.last_error).toBe("MAX_ATTEMPTS_REACHED");
    const [schedule] = await sql`SELECT chain_search_failed_since, retry_after FROM chain.transactions WHERE id = ${transactionId}`;
    expect(schedule).toEqual({ chain_search_failed_since: null, retry_after: null });
  });

  it("does not submit above the gas cap and keeps the state", async () => {
    chain.fee = 500_000_000_000n;
    await step();

    const row = await stateOf();
    expect(row.state).toBe("created");
    expect(row.last_error).toBe("FEE_ABOVE_CAP");
    // Does not consume an attempt. Once conditions change, it must proceed as-is.
    expect(row.attempts).toBe(0);
    expect(chain.submitted).toHaveLength(0);
  });

  it("sends with the fee quote that passed the cap check", async () => {
    // Letting the send estimate the fee again opens a window where a spike slips past the cap.
    // The whole quote travels, so what is sent is exactly what the cap judged.
    chain.fee = 42_000_000_000n;
    await step();

    expect(chain.submitted).toHaveLength(1);
    expect((chain.submitted[0] as { fees?: FeeQuote }).fees).toEqual({
      type: "eip1559",
      maxFeePerGas: 42_000_000_000n,
      maxPriorityFeePerGas: PRIORITY_FEE,
    });
  });

  it("checks and sends a legacy gas price the same way", async () => {
    // Nodes without EIP-1559 quote one gas price. It is the ceiling the cap judges.
    chain.quote = { type: "legacy", gasPrice: 500_000_000_000n };
    await step();
    expect((await stateOf()).last_error).toBe("FEE_ABOVE_CAP");

    chain.quote = { type: "legacy", gasPrice: 3_000_000_000n };
    await step();
    expect((chain.submitted[0] as { fees?: FeeQuote }).fees).toEqual(chain.quote);
  });

  it("revokes finality when a confirmed transaction is back in the mempool", async () => {
    await step();
    chain.observation = receipt(100, BLOCK_A);
    chain.head = 102;
    await step();
    expect((await stateOf()).state).toBe("confirmed");

    chain.observation = { kind: "pending" };
    await step();

    const row = await stateOf();
    expect(row.state).toBe("submitted");
    expect(row.confirmed_at).toBeNull();
    const events = await sql`
      SELECT detected_state FROM chain.reorg_events WHERE transaction_id = ${transactionId}
    `;
    expect(events).toHaveLength(1);
  });

  describe("reconciling with the chain when a send result was lost", () => {
    const LOST_HASH = `0x${"3d".repeat(32)}`;

    it("recovers the hash of an earlier attempt that anchored the batch instead of sending again", async () => {
      // The node accepted the first send but the answer never arrived (timeout, crash). A second
      // send would burn gas on BatchAlreadyExists and the proof would track the wrong transaction.
      chain.submitError = new Error("request timed out");
      await step();
      expect((await stateOf()).state).toBe("created");

      chain.submitError = null;
      chain.anchored = { root: ROOT, txHash: LOST_HASH };
      const result = await step();

      expect(result.to).toBe("submitted");
      expect(chain.submitted).toHaveLength(0);
      const row = await stateOf();
      expect(row.state).toBe("submitted");
      expect(row.tx_hash).toBe(LOST_HASH);
    });

    it("records the contract the recovered hash was found on", async () => {
      chain.anchored = { root: ROOT, txHash: LOST_HASH };
      await step();
      expect(await stateOf()).toMatchObject({ state: "submitted", tx_hash: LOST_HASH });
      expect(await contractOf()).toBe(config.contractAddress);
    });

    it("backs off with a recorded reason when the chain cannot be asked, and does not send", async () => {
      // Without an answer the worker must not send — and the row should say why it is waiting.
      chain.anchoredError = new Error("rpc unavailable");
      const result = await step();

      expect(shouldBackOff(result)).toBe(true);
      expect(result.reason).toBe("reconciliation_check_failed");
      expect(chain.submitted).toHaveLength(0);
      const row = await stateOf();
      expect(row.state).toBe("created");
      expect(row.last_error).toContain("reconciliation_check_failed");
    });

    it("stops for a person when the batch is on chain but its transaction is not found", async () => {
      chain.anchored = { root: ROOT, txHash: null };
      await step();

      const row = await stateOf();
      expect(row.state).toBe("reconciliation_required");
      expect(row.last_error).toBe("batch_on_chain_transaction_unknown");
      expect(chain.submitted).toHaveLength(0);
    });

    it("stops for a person when the batch id is on chain with a different root", async () => {
      chain.anchored = { root: `0x${"99".repeat(32)}`, txHash: LOST_HASH };
      await step();

      const row = await stateOf();
      expect(row.state).toBe("reconciliation_required");
      expect(row.last_error).toBe("batch_on_chain_with_different_root");
      expect(chain.submitted).toHaveLength(0);
    });

    it("follows the transaction that anchored the batch when a duplicate send reverts", async () => {
      // The first send was still in the mempool when the retry went out. Both were mined; ours
      // reverted with BatchAlreadyExists. The batch is anchored — by the first transaction.
      await step();
      chain.observation = receipt(100, BLOCK_A, "reverted");
      chain.anchored = { root: ROOT, txHash: LOST_HASH };
      await step();

      const row = await stateOf();
      expect(row.state).toBe("submitted");
      expect(row.tx_hash).toBe(LOST_HASH);
      expect(row.block_hash).toBeNull();
      // The reverted duplicate still burned gas. It stays in today's total.
      const [spent] = await sql<{ tx_hash: string }[]>`
        SELECT tx_hash FROM chain.gas_spend WHERE transaction_id = ${transactionId}
      `;
      expect(spent!.tx_hash).toBe(TX_HASH);
    });

    it("follows on the row's own contract after the configuration moved to another", async () => {
      // Sent to the first contract; the worker now sends to a later one. The duplicate reverted
      // because the first contract already held the batch, so that is where the other
      // transaction is found, and the followed hash stays paired with it.
      await step();
      expect(await contractOf()).toBe(config.contractAddress);
      chain.observation = receipt(100, BLOCK_A, "reverted");
      chain.anchored = { root: ROOT, txHash: LOST_HASH };
      chain.anchoredOn = config.contractAddress;
      const result = await stepOnce(sql, chain, { ...config, contractAddress: NEXT_CONTRACT }, log);

      expect(result).toMatchObject({ to: "submitted", reason: "duplicate_send_reverted" });
      expect(chain.anchoredAsked.at(-1)).toBe(config.contractAddress);
      expect(await stateOf()).toMatchObject({ state: "submitted", tx_hash: LOST_HASH });
      expect(await contractOf()).toBe(config.contractAddress);
    });

    it("follows on the configured contract for a row recorded without one, and records it", async () => {
      // A row hashed before the worker recorded the contract has only the configuration to go by.
      await sql`
        UPDATE chain.transactions
        SET state = 'submitted', tx_hash = ${TX_HASH}, submitted_at = now()
        WHERE id = ${transactionId}
      `;
      expect(await contractOf()).toBeNull();
      chain.observation = receipt(100, BLOCK_A, "reverted");
      chain.anchored = { root: ROOT, txHash: LOST_HASH };
      chain.anchoredOn = NEXT_CONTRACT;
      await stepOnce(sql, chain, { ...config, contractAddress: NEXT_CONTRACT }, log);

      expect(chain.anchoredAsked).toEqual([NEXT_CONTRACT]);
      expect(await stateOf()).toMatchObject({ state: "submitted", tx_hash: LOST_HASH });
      expect(await contractOf()).toBe(NEXT_CONTRACT);
    });

    it("backs off with a recorded reason when a reverted send cannot be checked against the chain", async () => {
      // Without an answer the worker cannot tell a duplicate from a real revert. It must not
      // mark the batch reverted, and the row should say why it is waiting.
      await step();
      chain.observation = receipt(100, BLOCK_A, "reverted");
      chain.anchoredError = new Error("rpc unavailable");
      const result = await step();

      expect(shouldBackOff(result)).toBe(true);
      expect(result.reason).toBe("duplicate_check_failed");
      const row = await stateOf();
      expect(row.state).toBe("submitted");
      expect(row.last_error).toContain("duplicate_check_failed");
    });
  });

  describe("failed chain reads are recorded on the row", () => {
    it("backs off with a recorded reason when the fee quote fails, and does not send", async () => {
      chain.feeError = new Error("rpc unavailable");
      const result = await step();

      expect(shouldBackOff(result)).toBe(true);
      expect(result.reason).toBe("fee_estimate_failed");
      expect(chain.submitted).toHaveLength(0);
      const row = await stateOf();
      expect(row.state).toBe("created");
      expect(row.last_error).toContain("fee_estimate_failed");
    });

    it("backs off with a recorded reason when the transaction cannot be looked up", async () => {
      await step();
      chain.observeError = new Error("rpc unavailable");
      const result = await step();

      expect(shouldBackOff(result)).toBe(true);
      expect(result.reason).toBe("observation_failed");
      const row = await stateOf();
      expect(row.state).toBe("submitted");
      expect(row.last_error).toContain("observation_failed");
    });
  });

  describe("RPC URLs in errors are masked before they are stored (L5)", () => {
    // Hosted RPC endpoints carry the API key in the path or query. viem quotes the URL in its
    // error messages, and last_error is served by `GET /anchor-batches` as `lastError`.
    const RPC_URL = "https://bsc.rpc.example/v1/SECRETPATHKEY?apikey=SECRETQUERYKEY";
    const viemError = (url: string) =>
      new Error(`HTTP request failed.\n\nStatus: 429\nURL: ${url}\nRequest body: {"method":"eth_call"}`);
    const masked = { ...config, rpcUrl: RPC_URL };
    const stepMasked = () => stepOnce(sql, chain, masked, log);

    function expectNoSecret(text: string | null | undefined) {
      expect(text ?? "").not.toContain("SECRETPATHKEY");
      expect(text ?? "").not.toContain("SECRETQUERYKEY");
      expect(text ?? "").not.toContain("SECRETOTHER");
    }

    it("masks the configured RPC URL when a send fails", async () => {
      chain.submitError = viemError(RPC_URL);
      await stepMasked();

      const row = await stateOf();
      expect(row.last_error).toContain("HTTP request failed");
      expectNoSecret(row.last_error);
      for (const record of logs) expectNoSecret(JSON.stringify(record));
    });

    it("masks the path and query of any other URL in the error", async () => {
      chain.submitError = viemError("https://fallback.example/rpc/SECRETOTHER?key=SECRETOTHER");
      await stepMasked();

      const row = await stateOf();
      expect(row.last_error).toContain("fallback.example");
      expectNoSecret(row.last_error);
    });

    it("masks it on failed chain reads too", async () => {
      chain.feeError = viemError(RPC_URL);
      await stepMasked();
      expectNoSecret((await stateOf()).last_error);

      chain.feeError = null;
      chain.anchoredError = viemError(RPC_URL);
      await stepMasked();
      expectNoSecret((await stateOf()).last_error);

      chain.anchoredError = null;
      await stepMasked();
      chain.observeError = viemError(RPC_URL);
      await stepMasked();
      const row = await stateOf();
      expect(row.last_error).toContain("observation_failed");
      expectNoSecret(row.last_error);
    });

    it("masks it when a reverted send cannot be checked against the chain", async () => {
      await stepMasked();
      chain.observation = receipt(100, BLOCK_A, "reverted");
      chain.anchoredError = viemError(RPC_URL);
      await stepMasked();

      const row = await stateOf();
      expect(row.last_error).toContain("duplicate_check_failed");
      expectNoSecret(row.last_error);
    });
  });

  describe("loop back-off (blocked outcomes do not spin)", () => {
    it("backs off when the submission is blocked by a cap", async () => {
      chain.fee = 500_000_000_000n;
      expect(shouldBackOff(await step())).toBe(true);
    });

    it("backs off while a submitted transaction is still pending", async () => {
      await step();
      chain.observation = { kind: "pending" };
      expect(shouldBackOff(await step())).toBe(true);
    });

    it("backs off after a failed send instead of spending every attempt at once", async () => {
      chain.submitError = new Error("rpc timeout");
      expect(shouldBackOff(await step())).toBe(true);
    });

    it("does not back off after progress", async () => {
      expect(shouldBackOff(await step())).toBe(false);
    });

    it("backs off when nothing is left to do", async () => {
      await sql`UPDATE chain.transactions SET state = 'failed' WHERE id = ${transactionId}`;
      expect(shouldBackOff(await step())).toBe(true);
    });
  });

  /** Safe service double. The real service cannot reproduce execution or rejection. */
  function fakeSafe(overrides: Partial<SafeProposer> = {}): SafeProposer {
    return {
      async nextNonce() {
        return 7;
      },
      async propose() {
        return { safeTxHash: `0x${"5a".repeat(32)}`, nonce: 7 };
      },
      async status() {
        return { kind: "pending", confirmations: 1, threshold: 3 };
      },
      ...overrides,
    };
  }

  const safeConfigOf = () => ({
    ...config,
    eoaAllowedChainIds: [] as number[],
    safeAddress: `0x${"ab".repeat(20)}`,
  });

  it("posts the proposal to the Safe service and records its identifier", async () => {
    const safe = fakeSafe();
    const result = await stepOnce(sql, chain, safeConfigOf(), log, safe);

    expect(result.to).toBe("proposed");
    const [proposal] = await sql<{ safe_tx_hash: string | null; state: string }[]>`
      SELECT safe_tx_hash, state FROM chain.anchor_proposals
      WHERE transaction_id = ${transactionId}
    `;
    // The identifier signers match against in the Safe UI. Without it, the proposal cannot be found.
    expect(proposal!.safe_tx_hash).toBe(`0x${"5a".repeat(32)}`);
    expect(proposal!.state).toBe("proposed");
  });

  it("records nothing in the DB when posting the proposal fails", async () => {
    const safe = fakeSafe({
      async propose() {
        throw new Error("service unavailable");
      },
    });

    const result = await stepOnce(sql, chain, safeConfigOf(), log, safe);

    // Marking an unposted proposal as `proposed` would make it look like it awaits signatures.
    expect(result.reason).toBe("propose_failed");
    expect((await stateOf()).state).toBe("created");
    const proposals = await sql`
      SELECT id FROM chain.anchor_proposals WHERE transaction_id = ${transactionId}
    `;
    expect(proposals).toHaveLength(0);
  });

  it("masks the Safe service URL, hostname included, in the stored error and the logs", async () => {
    const safeServiceUrl = "https://SAFEHOSTKEY.safe.example/api";
    const safe = fakeSafe({
      async propose() {
        throw new Error("POST https://SAFEHOSTKEY.safe.example/v1/safes/0xsafe/ failed: 503");
      },
    });

    await stepOnce(sql, chain, { ...safeConfigOf(), safeServiceUrl }, log, safe);

    const row = await stateOf();
    expect(row.last_error).toContain("safe_propose_failed");
    expect(row.last_error).not.toContain("SAFEHOSTKEY");
    for (const record of logs) expect(JSON.stringify(record)).not.toContain("SAFEHOSTKEY");
  });

  it("does not change state while signatures are being collected", async () => {
    const safe = fakeSafe();
    await stepOnce(sql, chain, safeConfigOf(), log, safe);

    const next = await stepOnce(sql, chain, safeConfigOf(), log, safe);
    expect(next.handled).toBe(false);
    expect((await stateOf()).state).toBe("proposed");
  });

  it("moves to the normal tracking path once executed on the Safe", async () => {
    const executedHash = `0x${"7c".repeat(32)}`;
    let executed = false;
    const safe = fakeSafe({
      async status() {
        return executed
          ? { kind: "executed", transactionHash: executedHash }
          : { kind: "pending", confirmations: 1, threshold: 3 };
      },
    });

    await stepOnce(sql, chain, safeConfigOf(), log, safe);
    executed = true;

    const result = await stepOnce(sql, chain, safeConfigOf(), log, safe);
    expect(result.to).toBe("submitted");

    const row = await stateOf();
    // The same finality depth and reorg watch apply. Executing via Safe does not exempt finality.
    expect(row.state).toBe("submitted");
    expect(row.tx_hash).toBe(executedHash);
  });

  it("records the proposal's target with the executed hash, not the worker's current contract", async () => {
    const executedHash = `0x${"7d".repeat(32)}`;
    let executed = false;
    const safe = fakeSafe({
      async status() {
        return executed
          ? { kind: "executed", transactionHash: executedHash }
          : { kind: "pending", confirmations: 1, threshold: 3 };
      },
    });

    await stepOnce(sql, chain, safeConfigOf(), log, safe);
    const [proposal] = await sql<{ contract_address: string }[]>`
      SELECT contract_address FROM chain.anchor_proposals WHERE transaction_id = ${transactionId}
    `;
    expect(proposal!.contract_address).toBe(config.contractAddress);

    // Owners execute after the worker was reconfigured for a new contract version. What they
    // executed is the proposal, which calls the contract it was built for.
    executed = true;
    const result = await stepOnce(sql, chain, { ...safeConfigOf(), contractAddress: NEXT_CONTRACT }, log, safe);
    expect(result.to).toBe("submitted");
    expect(await stateOf()).toMatchObject({ state: "submitted", tx_hash: executedHash });
    expect(await contractOf()).toBe(config.contractAddress);
  });

  it("does not repost automatically when rejected on the Safe", async () => {
    const safe = fakeSafe({
      async status() {
        return { kind: "rejected" };
      },
    });

    await stepOnce(sql, chain, safeConfigOf(), log, safe);
    const result = await stepOnce(sql, chain, safeConfigOf(), log, safe);

    expect(result.to).toBe("failed");
    // Reposting without checking why it was rejected gets it rejected again for the same reason.
    expect((await stateOf()).last_error).toBe("safe_proposal_rejected");
  });

  /** Adds another batch waiting in `created`. */
  async function addCreatedTransaction(): Promise<string> {
    const rowId = randomUUID();
    const externalId = `0x${rowId.replace(/-/g, "").repeat(2)}`;
    const id = randomUUID();
    await sql`
      INSERT INTO chain.anchor_batches (
        id, batch_id, merkle_root, manifest_hash,
        manifest_object_key, schema_version, record_count
      ) VALUES (
        ${rowId}, ${externalId}, ${ROOT}, ${MANIFEST}, 'manifests/more.json', '1', 1
      )
    `;
    await sql`
      INSERT INTO chain.transactions (id, batch_id, intent_key, chain_id, state)
      VALUES (${id}, ${rowId}, ${`anchor:${externalId}`}, ${CHAIN_ID}, 'created')
    `;
    return id;
  }

  /** A Safe double that hands out nonces in order and a distinct hash per nonce. */
  function sequentialSafe(statusOf: SafeProposer["status"]): SafeProposer {
    let nonce = 7;
    return {
      async nextNonce() {
        return nonce++;
      },
      async propose(input) {
        return { safeTxHash: `0x${input.nonce.toString(16).padStart(64, "0")}`, nonce: input.nonce };
      },
      status: statusOf,
    };
  }

  const hashOfNonce = (nonce: number) => `0x${nonce.toString(16).padStart(64, "0")}`;

  it("reads back every open proposal, not only the oldest", async () => {
    // The oldest proposal can wait for signatures indefinitely. A later one that was executed
    // must still reach the chain-tracking path.
    const laterId = await addCreatedTransaction();
    const executedHash = `0x${"7c".repeat(32)}`;
    const safe = sequentialSafe(async (safeTxHash) =>
      safeTxHash === hashOfNonce(8)
        ? { kind: "executed", transactionHash: executedHash }
        : { kind: "pending", confirmations: 1, threshold: 3 },
    );

    await stepOnce(sql, chain, safeConfigOf(), log, safe);
    await stepOnce(sql, chain, safeConfigOf(), log, safe);
    const result = await stepOnce(sql, chain, safeConfigOf(), log, safe);

    expect(result.transactionId).toBe(laterId);
    expect(result.to).toBe("submitted");
    expect((await stateOf()).state).toBe("proposed");
  });

  it("ends a proposal replaced on the Safe as failed, so it can be resubmitted", async () => {
    // A rejection in the Safe UI executes another transaction at the same nonce. Ours can never
    // execute; left as proposed it would wait forever without an alert.
    const safe = sequentialSafe(async () => ({ kind: "replaced", replacedBy: `0x${"99".repeat(32)}` }));

    await stepOnce(sql, chain, safeConfigOf(), log, safe);
    const result = await stepOnce(sql, chain, safeConfigOf(), log, safe);

    expect(result.to).toBe("failed");
    const row = await stateOf();
    expect(row.state).toBe("failed");
    expect(row.last_error).toBe("safe_proposal_replaced");
    const [proposal] = await sql<{ state: string }[]>`
      SELECT state FROM chain.anchor_proposals WHERE transaction_id = ${transactionId}
    `;
    expect(proposal!.state).toBe("rejected");
  });

  it("does not ask the Safe service about the same proposal within the recheck interval", async () => {
    // Every open proposal is read back now; unthrottled, that is one service call per proposal
    // per loop.
    let calls = 0;
    const safe = sequentialSafe(async () => {
      calls += 1;
      return { kind: "pending", confirmations: 1, threshold: 3 };
    });
    const throttled = { ...safeConfigOf(), recheckIntervalMs: 60_000 };

    await stepOnce(sql, chain, throttled, log, safe);
    await stepOnce(sql, chain, throttled, log, safe);
    await stepOnce(sql, chain, throttled, log, safe);

    expect(calls).toBe(1);
  });

  it("creates a Safe proposal instead of submitting on a chain where EOA is blocked", async () => {
    const safeConfig = {
      ...config,
      eoaAllowedChainIds: [] as number[],
      safeAddress: `0x${"ab".repeat(20)}`,
    };

    const result = await stepOnce(sql, chain, safeConfig, log);
    expect(result.to).toBe("proposed");

    // A proposal is not execution. Nothing was sent to the chain.
    expect(chain.submitted).toHaveLength(0);
    expect(chain.encoded).toHaveLength(1);

    const row = await stateOf();
    // Marking it submitted would wait forever for the receipt of a transaction that does not exist.
    expect(row.state).toBe("proposed");
    expect(row.tx_hash).toBeNull();

    const [proposal] = await sql<{ safe_address: string; calldata_hash: string; state: string }[]>`
      SELECT safe_address, calldata_hash, state FROM chain.anchor_proposals
      WHERE transaction_id = ${transactionId}
    `;
    expect(proposal!.state).toBe("proposed");
    expect(proposal!.safe_address).toBe(safeConfig.safeAddress);
  });

  it("proposed is not picked up again", async () => {
    const safeConfig = {
      ...config,
      eoaAllowedChainIds: [] as number[],
      safeAddress: `0x${"ab".repeat(20)}`,
    };
    await stepOnce(sql, chain, safeConfig, log);

    // Before execution on the Safe, no transaction exists on chain. Querying would judge it
    // "does not exist" and wrongly mark it dropped.
    const next = await stepOnce(sql, chain, safeConfig, log);
    expect(next.handled).toBe(false);
  });

  it("confirmed transactions do not starve pending ones", async () => {
    // Take the first one all the way to confirmed.
    await step();
    chain.observation = receipt(100, BLOCK_A);
    chain.head = 102;
    await step();
    expect((await stateOf()).state).toBe("confirmed");

    // A later batch. Picking only by age would keep re-picking the confirmed earlier row, and this
    // row would never be submitted.
    const laterBatchRowId = randomUUID();
    const laterBatchExternalId = `0x${laterBatchRowId.replace(/-/g, "").repeat(2)}`;
    const laterTransactionId = randomUUID();
    await sql`
      INSERT INTO chain.anchor_batches (
        id, batch_id, merkle_root, manifest_hash,
        manifest_object_key, schema_version, record_count
      ) VALUES (
        ${laterBatchRowId}, ${laterBatchExternalId}, ${ROOT}, ${MANIFEST},
        'manifests/later.json', '1', 1
      )
    `;
    await sql`
      INSERT INTO chain.transactions (id, batch_id, intent_key, chain_id, state)
      VALUES (
        ${laterTransactionId}, ${laterBatchRowId},
        ${`anchor:${laterBatchExternalId}`}, ${CHAIN_ID}, 'created'
      )
    `;

    chain.observation = { kind: "pending" };
    const result = await step();

    expect(result.transactionId).toBe(laterTransactionId);
    expect(result.to).toBe("submitted");
  });

  it("does not pick up transactions from another chain", async () => {
    await sql`UPDATE chain.transactions SET chain_id = 56, contract_address = NULL WHERE id = ${transactionId}`;
    const result = await step();
    expect(result.handled).toBe(false);
  });

  it("reports another chain's unsettled transactions, never this chain's", async () => {
    await relocateFixture(97);
    try {
      expect(await otherChainsInFlight(sql, CHAIN_ID, 60_000)).toContainEqual(
        expect.objectContaining({ chainId: 97 }),
      );
      expect((await otherChainsInFlight(sql, 97, 60_000)).map((c) => c.chainId)).not.toContain(97);
    } finally {
      await relocateFixture(CHAIN_ID);
    }
  });

  it("counts another chain's confirmed rows only while that chain still rechecks them", async () => {
    await step();
    chain.observation = receipt(100, BLOCK_A);
    chain.head = 102;
    expect(await step()).toMatchObject({ to: "confirmed" });
    await relocateFixture(97);
    try {
      // Inside the reorg watch: the old chain's worker must keep running.
      expect(await otherChainsInFlight(sql, CHAIN_ID, 60_000)).toContainEqual(
        expect.objectContaining({ chainId: 97 }),
      );
      // Past this worker's watch but not the conservative bound: the old chain's worker may have
      // watched longer, so it still counts.
      await sql`UPDATE chain.transactions SET confirmed_at = now() - interval '2 hours' WHERE id = ${transactionId}`;
      expect(await otherChainsInFlight(sql, CHAIN_ID, 60_000)).toContainEqual(
        expect.objectContaining({ chainId: 97, inFlight: 1 }),
      );
      // Past the bound, with no search to retry: settled.
      await sql`UPDATE chain.transactions SET confirmed_at = now() - interval '25 hours' WHERE id = ${transactionId}`;
      expect((await otherChainsInFlight(sql, CHAIN_ID, 60_000)).map((c) => c.chainId)).not.toContain(97);
      // A watch longer than the bound is used as is.
      expect(await otherChainsInFlight(sql, CHAIN_ID, 48 * 60 * 60 * 1000)).toContainEqual(
        expect.objectContaining({ chainId: 97, inFlight: 1 }),
      );
    } finally {
      await relocateFixture(CHAIN_ID);
    }
  });

  it("counts another chain's confirmed row until the deadline its worker stored", async () => {
    await step();
    chain.observation = receipt(100, BLOCK_A);
    chain.head = 102;
    expect(await step()).toMatchObject({ to: "confirmed" });
    await relocateFixture(97);
    const counted = async () =>
      (await otherChainsInFlight(sql, CHAIN_ID, 60_000)).find((c) => c.chainId === 97)?.inFlight ?? 0;
    try {
      // Confirmed past the 24 h floor, but that worker watches 48 h: still in flight.
      await sql`
        UPDATE chain.transactions
        SET confirmed_at = now() - interval '25 hours', reorg_watch_until = now() + interval '23 hours'
        WHERE id = ${transactionId}
      `;
      expect(await counted()).toBe(1);

      // Confirmed minutes ago, but that worker watches only briefly and is done: settled, with no
      // 24 h wait.
      await sql`
        UPDATE chain.transactions
        SET confirmed_at = now() - interval '10 minutes', reorg_watch_until = now() - interval '1 minute'
        WHERE id = ${transactionId}
      `;
      expect(await counted()).toBe(0);

      // No stored deadline (confirmed before it was stored): the conservative floor applies.
      await sql`UPDATE chain.transactions SET reorg_watch_until = NULL WHERE id = ${transactionId}`;
      expect(await counted()).toBe(1);
      await sql`UPDATE chain.transactions SET confirmed_at = now() - interval '25 hours' WHERE id = ${transactionId}`;
      expect(await counted()).toBe(0);
    } finally {
      await relocateFixture(CHAIN_ID);
    }
  });

  describe("the reorg watch of a confirmed row", () => {
    async function confirm() {
      await step();
      chain.observation = receipt(100, BLOCK_A);
      chain.head = 102;
      expect(await step()).toMatchObject({ to: "confirmed" });
    }
    /** Sets the confirmation and its stored deadline together, as the worker writes them. */
    const watch = (confirmedAgo: string, deadline: string | null) => sql`
      UPDATE chain.transactions
      SET confirmed_at = now() - ${confirmedAgo}::interval,
          reorg_watch_until = ${deadline === null ? null : sql`now() + ${deadline}::interval`}
      WHERE id = ${transactionId}
    `;
    const claimed = async (watchMs = config.reorgWatchMs) =>
      (await stepOnce(sql, chain, { ...config, reorgWatchMs: watchMs }, log)).transactionId === transactionId;
    const counted = async (watchMs: number) =>
      ((await otherChainsInFlight(sql, 97, watchMs)).find((c) => c.chainId === CHAIN_ID)?.inFlight ?? 0) > 0;

    it("is rechecked until the later of its stored deadline and this worker's own watch", async () => {
      await confirm();
      // Confirmed two hours ago under a three-hour watch; this worker now watches one hour: a
      // lowered watch never cuts the stored deadline short.
      await watch("2 hours", "1 hour");
      expect(await claimed()).toBe(true);
      // Confirmed a minute ago under a watch that has already run out; this one watches an hour:
      // a raised watch applies at once, before any extension caught the stored deadline up.
      await watch("1 minute", "-1 second");
      expect(await claimed()).toBe(true);
      // Past both.
      await watch("61 minutes", "-1 second");
      expect(await claimed()).toBe(false);
    });

    it("falls back to this worker's watch, to the millisecond, when it stored none", async () => {
      await confirm();
      await watch("30 minutes", null);
      expect(await claimed()).toBe(true);
      await watch("61 minutes", null);
      expect(await claimed()).toBe(false);
      // 1.2 s ago under a 1.4 s watch: still inside it. Rounded to whole seconds it would not be.
      await watch("1200 milliseconds", null);
      expect(await claimed(1_400)).toBe(true);
      await watch("1600 milliseconds", null);
      expect(await claimed(1_400)).toBe(false);
    });

    it.each([
      ["an old confirmation with a later deadline", "50 hours", "1 hour", true, true],
      // Only its own worker knows its watch; the report follows the stored deadline, which that
      // worker's periodic extension brings up to it.
      ["a recent confirmation whose deadline has passed", "1 minute", "-1 second", false, true],
      ["no deadline and a confirmation inside the watch", "47 hours", null, true, true],
      ["no deadline and a confirmation past the watch", "49 hours", null, false, false],
      ["an old confirmation whose deadline has passed", "49 hours", "-1 second", false, false],
    ] as const)("is reported from another chain and claimed by its own, for %s", async (_case, ago, deadline, reported, claimedHere) => {
      // A watch above the report's 24 h floor, so both use the same fallback.
      const watchMs = 48 * 60 * 60 * 1000;
      await confirm();
      await watch(ago, deadline);
      expect(await counted(watchMs)).toBe(reported);
      expect(await claimed(watchMs)).toBe(claimedHere);
    });

    it("is reported again once its own worker's extension catches the stored deadline up", async () => {
      // Its stored deadline passed — the extension failed, or had not run yet — but its own worker,
      // now on 48 h, still rechecks it; the next extension brings the report back in line.
      const watchMs = 48 * 60 * 60 * 1000;
      await confirm();
      await watch("1 minute", "-1 second");
      expect(await counted(watchMs)).toBe(false);
      expect(await claimed(watchMs)).toBe(true);
      expect(await extendReorgWatch(sql, CHAIN_ID, watchMs)).toBe(1);
      expect(await counted(watchMs)).toBe(true);
    });
  });

  describe("a raised reorg watch", () => {
    const HOUR = 60 * 60 * 1000;
    async function confirmedRow(chainId: number, confirmedAgo: string, deadline: string) {
      const id = randomUUID();
      await sql`
        INSERT INTO chain.transactions (
          id, intent_key, chain_id, state, tx_hash, block_number, block_hash,
          confirmations, confirmed_at, reorg_watch_until
        ) VALUES (
          ${id}, ${`watch:${id}`}, ${chainId}, 'confirmed', ${TX_HASH}, 100, ${BLOCK_A}, 3,
          now() - ${confirmedAgo}::interval, now() + ${deadline}::interval
        )
      `;
      return id;
    }
    const watchOf = async (id: string) => {
      const [row] = await sql<{ confirmed_at: Date; reorg_watch_until: Date; updated_at: Date }[]>`
        SELECT confirmed_at, reorg_watch_until, updated_at FROM chain.transactions WHERE id = ${id}
      `;
      return row!;
    };
    /** As the worker connects: its grants, through the 0103 trigger. */
    let worker: postgres.Sql;
    beforeAll(() => {
      worker = postgres(databaseUrl, {
        onnotice: () => {},
        prepare: false,
        connection: { role: "mpc_worker" },
      });
    });
    afterAll(async () => {
      await worker.end();
    });
    const extendAsWorker = (chainId: number, watchMs: number) => extendReorgWatch(worker, chainId, watchMs);
    /** Holds `statement` open on its own connection until the returned release is called. */
    async function holding(statement: (held: postgres.ReservedSql) => Promise<unknown>) {
      const held = await sql.reserve();
      await held`BEGIN`;
      await statement(held);
      return async () => {
        await held`ROLLBACK`;
        held.release();
      };
    }

    it("runs as the worker", async () => {
      const [who] = await worker<{ current_user: string }[]>`SELECT current_user`;
      expect(who!.current_user).toBe("mpc_worker");
    });

    it("extends on a later run a row another replica confirmed with a shorter watch", async () => {
      // This replica starts with 24 hours: nothing to extend yet.
      expect(await extendAsWorker(CHAIN_ID, 24 * HOUR)).toBe(0);
      // A replica still on 30 minutes confirms a row afterwards, mid rolling deploy.
      const id = await confirmedRow(CHAIN_ID, "1 minute", "29 minutes");
      expect(await extendAsWorker(CHAIN_ID, 24 * HOUR)).toBe(1);
      const after = await watchOf(id);
      expect(after.reorg_watch_until.getTime() - after.confirmed_at.getTime()).toBe(24 * HOUR);
    });

    it("skips a row another worker holds, and extends it on the next run", async () => {
      const id = await confirmedRow(CHAIN_ID, "20 minutes", "10 minutes");
      const before = await watchOf(id);
      const release = await holding((held) => held`SELECT 1 FROM chain.transactions WHERE id = ${id} FOR NO KEY UPDATE`);
      try {
        const started = Date.now();
        expect(await extendAsWorker(CHAIN_ID, 24 * HOUR)).toBe(0);
        expect(Date.now() - started).toBeLessThan(1_000);
        expect(await watchOf(id)).toEqual(before);
      } finally {
        await release();
      }
      expect(await extendAsWorker(CHAIN_ID, 24 * HOUR)).toBe(1);
    });

    it("gives up on a table lock instead of waiting for it", async () => {
      await confirmedRow(CHAIN_ID, "20 minutes", "10 minutes");
      // As a non-concurrent index build holds it.
      const release = await holding((held) => held`LOCK TABLE chain.transactions IN SHARE MODE`);
      try {
        const started = Date.now();
        await expect(extendAsWorker(CHAIN_ID, 24 * HOUR)).rejects.toMatchObject({ code: "55P03" });
        expect(Date.now() - started).toBeLessThan(5_000);
      } finally {
        await release();
      }
    });

    it("extends a row still inside its watch to confirmation plus the new watch", async () => {
      // Confirmed 20 minutes ago under a 30-minute watch; the worker restarts with 24 hours.
      const id = await confirmedRow(CHAIN_ID, "20 minutes", "10 minutes");
      const before = await watchOf(id);
      expect(await extendAsWorker(CHAIN_ID, 24 * HOUR)).toBe(1);
      const after = await watchOf(id);
      expect(after.reorg_watch_until.getTime() - after.confirmed_at.getTime()).toBe(24 * HOUR);
      // Nothing else of the confirmation moves, so the trigger keeps the new deadline.
      expect(after.confirmed_at).toEqual(before.confirmed_at);
      expect(after.updated_at).toEqual(before.updated_at);
      // An hour later, past where the 30-minute watch ended, it is still rechecked.
      await sql`UPDATE chain.transactions SET state = 'failed' WHERE id = ${transactionId}`;
      await sql`
        UPDATE chain.transactions
        SET confirmed_at = confirmed_at - interval '1 hour', reorg_watch_until = reorg_watch_until - interval '1 hour'
        WHERE id = ${id}
      `;
      chain.observation = receipt(100, BLOCK_A);
      chain.head = 102;
      expect(await stepOnce(sql, chain, { ...config, reorgWatchMs: 24 * HOUR }, log)).toMatchObject({ transactionId: id });
    });

    it("never shortens a deadline when the watch is lowered", async () => {
      const id = await confirmedRow(CHAIN_ID, "20 minutes", "23 hours");
      const before = await watchOf(id);
      expect(await extendAsWorker(CHAIN_ID, 30 * 60 * 1000)).toBe(0);
      expect(await watchOf(id)).toEqual(before);
    });

    it("does not revive a row confirmed longer ago than the watch", async () => {
      const id = await confirmedRow(CHAIN_ID, "25 hours", "-10 minutes");
      const before = await watchOf(id);
      expect(await extendAsWorker(CHAIN_ID, 24 * HOUR)).toBe(0);
      expect(await watchOf(id)).toEqual(before);
    });

    it("leaves another chain's rows to that chain's worker", async () => {
      const id = await confirmedRow(97, "20 minutes", "10 minutes");
      try {
        const before = await watchOf(id);
        expect(await extendAsWorker(CHAIN_ID, 24 * HOUR)).toBe(0);
        expect(await watchOf(id)).toEqual(before);
      } finally {
        await sql`DELETE FROM chain.transactions WHERE id = ${id}`;
      }
    });
  });

  it("reads the watch set through indexes, not every confirmed row ever kept", async () => {
    // Enough settled history that a scan costs more than the indexes (0104), as in production.
    const HISTORY_CHAIN = 424242;
    await sql`
      INSERT INTO chain.transactions (
        id, intent_key, chain_id, state, tx_hash, block_number, block_hash,
        confirmations, confirmed_at, reorg_watch_until, created_at, updated_at
      )
      SELECT gen_random_uuid(), 'history:' || g, ${HISTORY_CHAIN}, 'confirmed',
             '0x' || lpad(to_hex(g), 64, '0'), g, ${BLOCK_A}, 3,
             now() - g * interval '1 minute', now() - g * interval '1 minute' + interval '30 minutes',
             now() - g * interval '1 minute', now() - g * interval '1 minute'
      FROM generate_series(60, 60059) g
    `;
    await sql`ANALYZE chain.transactions`;
    const queries: { text: string; parameters: unknown[] }[] = [];
    const traced = postgres(databaseUrl, {
      onnotice: () => {},
      prepare: false,
      debug: (_connection, text, parameters) => {
        if (text.includes("t.reorg_watch_until > now()") || text.includes("t.confirmed_at > now()")) {
          queries.push({ text, parameters });
        }
      },
    });
    try {
      await otherChainsInFlight(traced, CHAIN_ID, config.reorgWatchMs);
      expect(await stepOnce(traced, chain, { ...config, chainId: HISTORY_CHAIN }, log)).toMatchObject({ handled: false });
      // No history row is inside a 30-minute watch, so this changes nothing; its plan is read below.
      expect(await extendReorgWatch(traced, HISTORY_CHAIN, 30 * 60 * 1000)).toBe(0);
      // The other-chain report, the claim and the watch extension.
      expect(queries).toHaveLength(3);
      for (const { text, parameters } of queries) {
        const [explained] = await sql.unsafe<{ "QUERY PLAN": { Plan: PlanNode }[] }[]>(
          `EXPLAIN (FORMAT JSON) ${text}`,
          parameters as postgres.ParameterOrJSON<never>[],
        );
        const nodes = flatten(explained!["QUERY PLAN"][0]!.Plan);
        expect(nodes.filter((n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "transactions")).toEqual([]);
        const used = nodes.map((n) => n["Index Name"]);
        // The report ranges over the stored deadline (and, without one, the confirmation time);
        // the claim also over the confirmation time, for its own-watch floor; the extension over
        // the confirmation time alone.
        if (text.includes("WITH transactions AS")) expect(used).toContain("transactions_reorg_watch_idx");
        else if (text.includes("LIMIT 1")) expect(used).toEqual(expect.arrayContaining(["transactions_reorg_watch_idx", "transactions_confirmed_at_idx"]));
        else expect(used).toContain("transactions_confirmed_at_idx");
      }
    } finally {
      await traced.end();
      // Nothing references these rows. Without skipping the foreign-key triggers, each delete
      // scans these rows for one naming it as its replacement: no index leads with
      // `replaced_by_id`, and all 60,000 share the Registry.
      await sql.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`DELETE FROM chain.transactions WHERE chain_id = ${HISTORY_CHAIN}`;
      });
      await sql`ANALYZE chain.transactions`;
      const [left] = await sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM chain.transactions WHERE chain_id = ${HISTORY_CHAIN}
      `;
      expect(left!.n).toBe(0);
    }
  }, 30_000);

  describe("a requested chain move", () => {
    const NEW_CHAIN = 97;
    const OLD_CONTRACT = `0x${"0d".repeat(20)}`;
    const moves = () => processChainMoves(sql, chain, config, log);
    /** The case's row, sent once to `contract` and left `state`, with a move requested. */
    async function requested(state: string, contract: string | null = OLD_CONTRACT, hash: string | null = null) {
      await sql`
        UPDATE chain.transactions
        SET state = ${state}, tx_hash = ${hash}, contract_address = ${contract}, attempts = 3,
            submitted_at = now() - interval '1 hour', last_error = 'boom',
            move_to_chain_id = ${NEW_CHAIN}, move_requested_at = now()
        WHERE id = ${transactionId}
      `;
    }
    const rowOf = async () =>
      (await sql`SELECT * FROM chain.transactions WHERE id = ${transactionId}`)[0]!;
    const audits = async () =>
      sql<{ command: string; reason: string; detail: Record<string, unknown> }[]>`
        SELECT command, reason, detail FROM audit.events
        WHERE resource_type = 'anchor_batch' AND resource_id = ${batchRowId} ORDER BY id
      `;
    const unchangedRequest = async () =>
      expect(await rowOf()).toMatchObject({ chain_id: CHAIN_ID, move_to_chain_id: NEW_CHAIN, state: "failed" });

    afterEach(async () => {
      // Back on this chain, where the next case's setup clears it with its sends and gas.
      await sql`
        UPDATE chain.transactions
        SET chain_id = ${CHAIN_ID}, state = 'failed', tx_hash = NULL, contract_address = NULL, move_to_chain_id = NULL, move_requested_at = NULL,
            move_checked_at = NULL, move_wait_reason = NULL
        WHERE id = ${transactionId}
      `;
    });

    it("moves and resets the row when no contract on this chain holds the batch", async () => {
      await requested("failed");
      // The recorded contract, the configured one, then every other this chain's registry holds
      // (append-only: earlier cases' contracts stay in it).
      const registered = await sql<{ contract_address: string }[]>`
        SELECT contract_address FROM chain.anchor_contracts
        WHERE chain_id = ${CHAIN_ID} ORDER BY first_seen_at, contract_address
      `;
      expect(registered.map((r) => r.contract_address)).toContain(OLD_CONTRACT);
      const checked = [...new Set([OLD_CONTRACT, config.contractAddress, ...registered.map((r) => r.contract_address)])];
      expect(await moves()).toEqual([
        {
          kind: "moved",
          transactionId,
          toChainId: NEW_CHAIN,
          contractsChecked: checked,
        },
      ]);
      expect(chain.anchoredAsked).toEqual(checked);
      expect(await rowOf()).toMatchObject({
        chain_id: NEW_CHAIN, state: "created", attempts: 0, tx_hash: null, contract_address: null,
        block_number: null, block_hash: null, confirmations: 0, confirmed_at: null,
        submitted_at: null, chain_search_failed_since: null, retry_after: null,
        reorg_watch_until: null, last_error: "resubmitted_from_failed",
        move_to_chain_id: null, move_requested_at: null, move_checked_at: null, move_wait_reason: null,
      });
      expect(await audits()).toEqual([
        expect.objectContaining({
          command: "anchor.batch.chain_moved",
          reason: "from_failed",
          detail: expect.objectContaining({
            actor: "anchor_worker", fromChainId: CHAIN_ID, toChainId: NEW_CHAIN,
            contractsChecked: checked,
          }),
        }),
      ]);
      expect(logs).toContainEqual(expect.objectContaining({ msg: "anchor.chain_move.done", toChainId: NEW_CHAIN }));

      // The new chain's worker claims it like any new row; the old one no longer sees it.
      expect(await moves()).toEqual([]);
      expect(await step()).toMatchObject({ handled: false });
      const fresh = new FakeChain();
      expect(await stepOnce(sql, fresh, { ...config, chainId: NEW_CHAIN, eoaAllowedChainIds: [NEW_CHAIN] }, log))
        .toMatchObject({ transactionId, to: "created" });
      expect(await rowOf()).toMatchObject({ last_error: `EOA_SUBMISSION_NOT_ALLOWED_ON_CHAIN_${NEW_CHAIN}` });
    });

    it.each([
      ["the stored root, with its transaction", { root: ROOT, txHash: TX_HASH_2 }, "submitted", "reconciled_from_chain"],
      ["another root", { root: `0x${"99".repeat(32)}`, txHash: TX_HASH_2 }, "reconciliation_required", "batch_on_chain_with_different_root"],
      ["no transaction found", { root: ROOT, txHash: null }, "reconciliation_required", "batch_on_chain_transaction_unknown"],
    ] as const)("refuses the move when this chain holds the batch with %s", async (_case, anchored, to, reason) => {
      await requested("dropped");
      chain.anchored = anchored;
      chain.anchoredOn = OLD_CONTRACT;
      expect(await moves()).toEqual([{ kind: "refused_on_chain", transactionId, to, contract: OLD_CONTRACT }]);
      const row = await rowOf();
      expect(row).toMatchObject({ chain_id: CHAIN_ID, state: to, last_error: reason, move_to_chain_id: null, move_requested_at: null });
      if (to === "submitted") expect(row).toMatchObject({ tx_hash: TX_HASH_2, contract_address: OLD_CONTRACT });
      expect((await audits()).map((a) => a.command)).toEqual(["anchor.batch.chain_move_refused"]);
      expect(logs).toContainEqual(expect.objectContaining({ msg: "anchor.chain_move.refused_on_chain", reason }));
      // Adopted, the old chain's worker tracks it on as any submitted row.
      if (to === "submitted") {
        chain.observation = receipt(100, BLOCK_A);
        expect(await step()).toMatchObject({ transactionId, from: "submitted" });
      }
    });

    it("finds the batch on the configured contract when the row recorded none", async () => {
      await requested("reconciliation_required", null);
      chain.anchored = { root: ROOT, txHash: TX_HASH_2 };
      chain.anchoredOn = config.contractAddress;
      expect(await moves()).toEqual([
        { kind: "refused_on_chain", transactionId, to: "submitted", contract: config.contractAddress },
      ]);
    });

    it.each([
      ["an unsettled send of the row on this chain", "open_send"],
      ["an open Safe proposal", "open_proposal"],
      ["a signer transaction not yet mined", "signer_pending"],
      ["a failed chain read", "check_failed"],
    ] as const)("waits, and leaves the request, while there is %s", async (_case, reason) => {
      await requested("failed");
      if (reason === "open_send") {
        await sql`
          INSERT INTO chain.anchor_sends (chain_id, tx_hash, transaction_id)
          VALUES (${CHAIN_ID}, ${TX_HASH}, ${transactionId})
        `;
      } else if (reason === "open_proposal") {
        await sql`
          INSERT INTO chain.anchor_proposals (
            id, transaction_id, chain_id, safe_address, contract_address, calldata, calldata_hash
          ) VALUES (
            ${randomUUID()}, ${transactionId}, ${CHAIN_ID}, ${`0x${"5a".repeat(20)}`},
            ${OLD_CONTRACT}, '0x00', ${`0x${"ab".repeat(32)}`}
          )
        `;
      } else if (reason === "signer_pending") {
        chain.signerPending = true;
      } else {
        chain.anchoredError = new Error("HTTP request failed. URL: https://rpc.test/v2/SECRETKEY99");
      }
      expect(await moves()).toEqual([{ kind: "waiting", transactionId, reason }]);
      await unchangedRequest();
      // Stamped, so requests checked longer ago come first next run.
      expect(await rowOf()).toMatchObject({ move_wait_reason: reason, move_checked_at: expect.any(Date) });
      expect(await audits()).toEqual([]);
      const logged = logs.find((l) => l["msg"] === "anchor.chain_move.waiting");
      expect(logged).toMatchObject({ reason });
      expect(JSON.stringify(logs)).not.toContain("SECRETKEY99");
      // Nothing is asked of the chain before what is ours has settled.
      if (reason === "open_send" || reason === "open_proposal" || reason === "signer_pending") {
        expect(chain.anchoredAsked).toEqual([]);
      }
    });

    /** A send of this row on this chain, settled as `reason`. */
    const settledSend = (hash: string, reason: "receipt" | "operator") => sql`
      INSERT INTO chain.anchor_sends (chain_id, tx_hash, transaction_id, settled_at, settled_reason)
      VALUES (${CHAIN_ID}, ${hash}, ${transactionId}, now(), ${reason})
    `;
    const CONTRACT_A = `0x${"0a".repeat(20)}`;

    it("asks the contract a landed send stored the batch on, though no row records it any more", async () => {
      // Sent to A, dropped, resubmitted (contract cleared), mined into A after all; the contract
      // was then changed, and the next attempt failed before it was broadcast.
      await requested("failed", null);
      await settledSend(TX_HASH_2, "receipt");
      chain.observation = {
        ...receipt(100, BLOCK_A),
        rootSubmissions: [{ contract: CONTRACT_A, batchId: batchExternalId.toLowerCase(), root: ROOT }],
      } as Observation;
      chain.anchored = { root: ROOT, txHash: TX_HASH_2 };
      chain.anchoredOn = CONTRACT_A;
      chain.head = 102;
      expect(await moves()).toEqual([{ kind: "refused_on_chain", transactionId, to: "submitted", contract: CONTRACT_A }]);
      expect(chain.anchoredAsked).toContain(CONTRACT_A);
      expect(await rowOf()).toMatchObject({ chain_id: CHAIN_ID, tx_hash: TX_HASH_2, contract_address: CONTRACT_A });
    });

    it("asks a contract no row names any more, from the registry", async () => {
      // Another row was sent to A on this chain, then moved away: its contract was cleared and
      // its chain changed, so no row on this chain names A. The batch is on A all the same.
      await requested("failed", null);
      const other = randomUUID();
      await sql`
        INSERT INTO chain.transactions (id, intent_key, chain_id, state, tx_hash, contract_address)
        VALUES (${other}, ${`other:${randomUUID()}`}, ${CHAIN_ID}, 'failed', ${TX_HASH_2}, ${CONTRACT_A})
      `;
      await sql`
        UPDATE chain.transactions
        SET chain_id = ${NEW_CHAIN}, state = 'failed', tx_hash = NULL, contract_address = NULL
        WHERE id = ${other}
      `;
      expect(
        await sql`SELECT 1 FROM chain.transactions WHERE chain_id = ${CHAIN_ID} AND contract_address = ${CONTRACT_A}`,
      ).toHaveLength(0);
      chain.anchored = { root: ROOT, txHash: TX_HASH_2 };
      chain.anchoredOn = CONTRACT_A;
      expect(await moves()).toEqual([{ kind: "refused_on_chain", transactionId, to: "submitted", contract: CONTRACT_A }]);
      expect(chain.anchoredAsked).toContain(CONTRACT_A);
      expect(await rowOf()).toMatchObject({ chain_id: CHAIN_ID, move_to_chain_id: null });
    });

    it("skips a registered address without code, and says so", async () => {
      const typo = `0x${"0e".repeat(19)}0f`;
      await registerAnchorContract(sql, CHAIN_ID, typo);
      chain.withoutCode.add(typo);
      await requested("failed", null);
      expect(await moves()).toMatchObject([{ kind: "moved", transactionId }]);
      expect(chain.codeAsked).toContain(typo);
      expect(chain.anchoredAsked).not.toContain(typo);
      const [moved] = await audits();
      expect(moved).toMatchObject({
        command: "anchor.batch.chain_moved",
        detail: { contractsWithoutCode: [typo], contractsChecked: expect.not.arrayContaining([typo]) },
      });
      expect(logs).toContainEqual(
        expect.objectContaining({ msg: "anchor.chain_move.done", contractsWithoutCode: [typo] }),
      );
    });

    it("waits when a contract with code cannot be read, whatever else has no code", async () => {
      const typo = `0x${"0e".repeat(19)}0f`;
      const reverting = `0x${"0e".repeat(19)}10`;
      await registerAnchorContract(sql, CHAIN_ID, typo);
      await registerAnchorContract(sql, CHAIN_ID, reverting);
      chain.withoutCode.add(typo);
      chain.anchoredFailOn = reverting;
      await requested("failed", null);
      expect(await moves()).toEqual([{ kind: "waiting", transactionId, reason: "check_failed" }]);
      await unchangedRequest();
      expect(await audits()).toEqual([]);
    });

    it("waits when whether an address has code cannot be read", async () => {
      await requested("failed", null);
      chain.codeError = new Error("rpc down");
      expect(await moves()).toEqual([{ kind: "waiting", transactionId, reason: "check_failed" }]);
      expect(chain.anchoredAsked).toEqual([]);
      await unchangedRequest();
    });

    it("asks a contract only a worker's startup registered", async () => {
      const startupOnly = `0x${"0c".repeat(20)}`;
      await registerAnchorContract(sql, CHAIN_ID, startupOnly.toUpperCase().replace("0X", "0x"));
      await registerAnchorContract(sql, CHAIN_ID, startupOnly);
      expect(
        await sql`SELECT contract_address FROM chain.anchor_contracts WHERE chain_id = ${CHAIN_ID} AND contract_address = ${startupOnly}`,
      ).toHaveLength(1);
      await requested("failed", null);
      chain.anchored = { root: ROOT, txHash: TX_HASH_2 };
      chain.anchoredOn = startupOnly;
      expect(await moves()).toEqual([{ kind: "refused_on_chain", transactionId, to: "submitted", contract: startupOnly }]);
    });

    it("records where it was found for a row of the same hash that recorded no contract", async () => {
      // A row from before contracts were recorded (0101 left it NULL): its own transaction stored
      // the batch on A, which is no longer configured. Tracking it on must ask A.
      await requested("dropped", null, TX_HASH);
      chain.anchored = { root: ROOT, txHash: TX_HASH };
      chain.anchoredOn = CONTRACT_A;
      expect(await moves()).toEqual([{ kind: "refused_on_chain", transactionId, to: "submitted", contract: CONTRACT_A }]);
      expect(await rowOf()).toMatchObject({
        chain_id: CHAIN_ID, state: "submitted", tx_hash: TX_HASH, contract_address: CONTRACT_A,
        last_error: "reconciled_from_chain", move_to_chain_id: null,
      });
      // The recorded pair is frozen again (0101).
      await expect(
        sql`UPDATE chain.transactions SET contract_address = ${config.contractAddress} WHERE id = ${transactionId}`,
      ).rejects.toMatchObject({ code: "23514" });
    });

    it("keeps the recorded contract of the same hash", async () => {
      await requested("dropped", OLD_CONTRACT, TX_HASH);
      chain.anchored = { root: ROOT, txHash: TX_HASH };
      chain.anchoredOn = OLD_CONTRACT;
      expect(await moves()).toEqual([{ kind: "refused_on_chain", transactionId, to: "submitted", contract: OLD_CONTRACT }]);
      expect(await rowOf()).toMatchObject({ tx_hash: TX_HASH, contract_address: OLD_CONTRACT });
    });

    it("asks every contract a row on this chain recorded", async () => {
      await requested("failed", null);
      await sql`
        INSERT INTO chain.transactions (id, intent_key, chain_id, state, tx_hash, contract_address)
        VALUES (${randomUUID()}, ${`other:${randomUUID()}`}, ${CHAIN_ID}, 'failed', ${TX_HASH_2}, ${CONTRACT_A})
      `;
      chain.anchored = { root: ROOT, txHash: TX_HASH_2 };
      chain.anchoredOn = CONTRACT_A;
      expect(await moves()).toEqual([{ kind: "refused_on_chain", transactionId, to: "submitted", contract: CONTRACT_A }]);
    });

    it.each([
      ["settled by an operator", "operator"],
      ["settled by a receipt the node no longer returns", "receipt"],
    ] as const)("refuses, for a person, a row with a send %s", async (_case, reason) => {
      await requested("failed", null);
      await settledSend(TX_HASH_2, reason);
      chain.observation = { kind: "unknown" };
      expect(await moves()).toEqual([{ kind: "refused", transactionId, reason: "send_outcome_unknown" }]);
      expect(await rowOf()).toMatchObject({
        chain_id: CHAIN_ID, state: "reconciliation_required",
        last_error: "chain_move_refused_send_outcome_unknown", move_to_chain_id: null, move_checked_at: null,
      });
      expect((await audits()).map((a) => [a.command, a.reason])).toEqual([["anchor.batch.chain_move_refused", "send_outcome_unknown"]]);
    });

    it("moves a row whose landed send stored nothing", async () => {
      // A reverted send was mined and settled by its receipt; its receipt shows no RootSubmitted.
      await requested("reverted", null);
      await settledSend(TX_HASH_2, "receipt");
      chain.observation = receipt(100, BLOCK_A, "reverted");
      chain.head = 102;
      expect(await moves()).toMatchObject([{ kind: "moved", transactionId }]);
    });

    describe("Safe execution finality before a chain move", () => {
      const executionHash = `0x${"7e".repeat(32)}`;
      const safeConfig = () => ({ ...safeConfigOf(), finalityTag: "safe" as const });
      const safeMoves = () => processChainMoves(sql, chain, safeConfig(), log);
      async function executed(status: "success" | "reverted" = "success", successful = status === "success") {
        let done = false;
        const real = createSafeClient({
          serviceUrl: "https://safe.test", chainId: CHAIN_ID,
          proposerPrivateKey: `0x${"11".repeat(32)}`,
          fetchImpl: (async () => Response.json({
            isExecuted: true, isSuccessful: successful, transactionHash: executionHash,
          })) as typeof fetch,
        });
        const safe = fakeSafe({ async status(hash) {
          return done ? real.status(hash) : { kind: "pending", confirmations: 1, threshold: 3 };
        } });
        expect(await stepOnce(sql, chain, safeConfig(), log, safe)).toMatchObject({ to: "proposed" });
        done = true;
        expect(await stepOnce(sql, chain, safeConfig(), log, safe)).toMatchObject({ to: "submitted" });
        chain.observation = receipt(100, BLOCK_A, status, { rootSubmissions: [] });
        chain.finalized = 99;
        const tracked = await stepOnce(sql, chain, safeConfig(), log, safe);
        expect(tracked.to).toBe(status === "success" ? "reconciliation_required" : "reverted");
        expect(await sql`SELECT 1 FROM chain.anchor_sends WHERE transaction_id = ${transactionId}`).toHaveLength(0);
        await sql`UPDATE chain.transactions SET move_to_chain_id = ${NEW_CHAIN}, move_requested_at = now() WHERE id = ${transactionId}`;
        return (await sql`SELECT id FROM chain.anchor_proposals WHERE transaction_id = ${transactionId}`)[0]!.id as string;
      }
      it.each(["success", "reverted"] as const)("blocks shallow %s Safe execution without an EOA send ledger", async (status) => {
        await executed(status);
        expect(await safeMoves()).toEqual([{ kind: "waiting", transactionId, reason: "open_send" }]);
        chain.head = 110;
        expect(await safeMoves()).toEqual([{ kind: "waiting", transactionId, reason: "open_send" }]);
        chain.finalized = 100;
        if (status === "success") expect(await safeMoves()).toMatchObject([{ kind: "moved", transactionId }]);
        else expect(await safeMoves()).toEqual([{ kind: "refused", transactionId, reason: "send_outcome_unknown" }]);
      });
      it("records an unsuccessful execution reported by the real Safe client before permitting a move", async () => {
        const proposalId = await executed("success", false);
        expect(await sql`SELECT execution_tx_hash FROM chain.safe_execution_history WHERE proposal_id = ${proposalId}`)
          .toEqual([{ execution_tx_hash: executionHash }]);
        expect(await safeMoves()).toEqual([{ kind: "waiting", transactionId, reason: "open_send" }]);
        chain.head = 110;
        chain.finalized = 100;
        expect(await safeMoves()).toMatchObject([{ kind: "moved", transactionId }]);
      });
      it("retains the execution hash after resubmission clears the current hash", async () => {
        const proposalId = await executed();
        await sql`UPDATE chain.transactions SET tx_hash = NULL, contract_address = NULL, updated_at = now() WHERE id = ${transactionId}`;
        const [history] = await sql`SELECT execution_tx_hash FROM chain.safe_execution_history WHERE proposal_id = ${proposalId}`;
        expect(history!.execution_tx_hash).toBe(executionHash);
        expect(await safeMoves()).toEqual([{ kind: "waiting", transactionId, reason: "open_send" }]);
      });
      it("follows an old-chain root when a shallow Safe execution is re-mined successfully", async () => {
        await executed();
        expect(await safeMoves()).toMatchObject([{ kind: "waiting" }]);
        chain.observation = receipt(101, BLOCK_B, "success");
        chain.anchored = { root: ROOT, txHash: executionHash };
        chain.head = 103;
        chain.finalized = 101;
        expect(await safeMoves()).toMatchObject([{ kind: "refused_on_chain", transactionId, to: "submitted" }]);
        expect((await rowOf()).chain_id).toBe(CHAIN_ID);
      });
      it("refuses a legacy executed proposal without a verified execution mapping", async () => {
        await requested("failed", null);
        await sql`INSERT INTO chain.anchor_proposals (id, transaction_id, chain_id, safe_address, contract_address, calldata, calldata_hash, safe_tx_hash, state)
          VALUES (${randomUUID()}, ${transactionId}, ${CHAIN_ID}, ${safeConfig().safeAddress!}, ${config.contractAddress}, '0xdeadbeef', ${ROOT}, ${MANIFEST}, 'executed')`;
        expect(await safeMoves()).toEqual([{ kind: "refused", transactionId, reason: "send_outcome_unknown" }]);
      });
      it("does not confuse a final Safe revert with logical nonce consumption after the current hash is cleared", async () => {
        await executed("reverted");
        await sql`UPDATE chain.transactions SET tx_hash = NULL, contract_address = NULL, updated_at = now() WHERE id = ${transactionId}`;
        chain.head = 110;
        chain.finalized = 100;
        expect(await safeMoves()).toEqual([{ kind: "refused", transactionId, reason: "send_outcome_unknown" }]);
      });
      it("skips a move if new execution history appears after the RPC snapshot", async () => {
        const proposalId = await executed();
        chain.head = 110;
        chain.finalized = 100;
        const original = chain.anchoredBatch.bind(chain);
        let inserted = false;
        chain.anchoredBatch = async (batch, contract) => {
          if (!inserted) {
            inserted = true;
            await sql`INSERT INTO chain.safe_execution_history (proposal_id, transaction_id, chain_id, execution_tx_hash)
              VALUES (${proposalId}, ${transactionId}, ${CHAIN_ID}, ${TX_HASH_2})`;
          }
          return original(batch, contract);
        };
        expect(await safeMoves()).toEqual([{ kind: "skipped", transactionId }]);
        expect((await rowOf()).move_to_chain_id).toBe(NEW_CHAIN);
      });
    });

    describe("verified contract history before a chain move", () => {
      // Preserve the append-only production marker itself. A separate empty table represents
      // an upgraded deployment whose operator has not reconciled its lost historical rows yet.
      async function unverifiedHistory(work: (approve: () => Promise<void>) => Promise<void>, markerTableExists = true) {
        const saved = `registry_verification_${randomUUID().replace(/-/g, "")}`;
        await sql.begin(async (tx) => {
          await tx`ALTER TABLE chain.anchor_contract_registry_verification RENAME TO ${tx(saved)}`;
          if (markerTableExists) {
            await tx`CREATE TABLE chain.anchor_contract_registry_verification (LIKE chain.${tx(saved)} INCLUDING DEFAULTS INCLUDING CONSTRAINTS)`;
          }
        });
        try {
          await work(async () => {
            await sql`
              INSERT INTO chain.anchor_contract_registry_verification (id, basis, evidence_note)
              VALUES (true, 'operator_reconciliation', 'Isolated test operator reviewed prior contracts before permitting chain moves')
            `;
          });
        } finally {
          await sql.begin(async (tx) => {
            if (markerTableExists) await tx`DROP TABLE chain.anchor_contract_registry_verification`;
            await tx`ALTER TABLE chain.${tx(saved)} RENAME TO anchor_contract_registry_verification`;
          });
        }
      }

      it("keeps an absent-batch move with no sends pending until an operator verifies history", async () => {
        await requested("failed", null);
        await unverifiedHistory(async (approve) => {
          expect(await moves()).toEqual([{ kind: "waiting", transactionId, reason: "check_failed" }]);
          await unchangedRequest();
          expect(await audits()).toEqual([]);
          expect(chain.anchoredAsked).toEqual([]);
          expect(logs).toContainEqual(expect.objectContaining({ msg: "anchor.chain_move.waiting", error: expect.stringContaining("history is unverified") }));
          await approve();
          expect(await moves()).toMatchObject([{ kind: "moved", transactionId }]);
        });
      });

      it("also retains the request when the verification-table migration has not run", async () => {
        await requested("failed", null);
        await unverifiedHistory(async () => {
          expect(await moves()).toEqual([{ kind: "waiting", transactionId, reason: "check_failed" }]);
          await unchangedRequest();
          expect(await audits()).toEqual([]);
        }, false);
      });

      it("finds an old anchor once the operator restores its contract and approves history", async () => {
        const lostContract = `0x${"d7".repeat(20)}`;
        await requested("failed", null);
        chain.anchored = { root: ROOT, txHash: TX_HASH_2 };
        chain.anchoredOn = lostContract;
        await unverifiedHistory(async (approve) => {
          expect(await moves()).toEqual([{ kind: "waiting", transactionId, reason: "check_failed" }]);
          await registerAnchorContract(sql, CHAIN_ID, lostContract);
          // Repairing the known rows alone is not operator authorization of complete history.
          expect(await moves()).toEqual([{ kind: "waiting", transactionId, reason: "check_failed" }]);
          await approve();
          expect(await moves()).toEqual([{ kind: "refused_on_chain", transactionId, to: "submitted", contract: lostContract }]);
          expect(await rowOf()).toMatchObject({ chain_id: CHAIN_ID, contract_address: lostContract, move_to_chain_id: null });
        });
      });
    });

    describe("receipt finality before a chain move", () => {
      const safeMoves = (finalityTag: "safe" | "finalized" = "safe") =>
        processChainMoves(sql, chain, { ...config, finalityTag }, log);
      async function revertedSend() {
        await requested("reverted", null);
        await settledSend(TX_HASH_2, "receipt");
        chain.observation = receipt(100, BLOCK_A, "reverted");
      }
      async function expectWaiting(reason = "open_send") {
        expect(await rowOf()).toMatchObject({ chain_id: CHAIN_ID, state: "reverted", move_to_chain_id: NEW_CHAIN, move_wait_reason: reason });
        expect(await audits()).toEqual([]);
      }

      it.each([100, 101])("waits at head %s for a settled reverted receipt to reach depth, even with no pending signer or stored batch", async (head) => {
        await revertedSend();
        chain.head = head;
        expect(chain.signerPending).toBe(false);
        expect(chain.anchored).toBeNull();
        expect(await moves()).toEqual([{ kind: "waiting", transactionId, reason: "open_send" }]);
        await expectWaiting();
        expect(chain.anchoredAsked).toEqual([]);
        chain.head = 102;
        expect(await moves()).toMatchObject([{ kind: "moved", transactionId }]);
        expect(chain.finalizedTags).toEqual([]);
      });

      it.each(["safe", "finalized"] as const)("requires the %s tag as well as sufficient depth", async (tag) => {
        await revertedSend();
        chain.head = 110;
        chain.finalized = 99;
        expect(await safeMoves(tag)).toEqual([{ kind: "waiting", transactionId, reason: "open_send" }]);
        await expectWaiting();
        chain.finalized = 100;
        expect(await safeMoves(tag)).toMatchObject([{ kind: "moved", transactionId }]);
        expect(chain.finalizedTags).toEqual([tag, tag]);
      });

      it("does not let an advanced finality tag substitute for confirmation depth", async () => {
        await revertedSend();
        chain.head = 101;
        chain.finalized = 101;
        expect(await safeMoves()).toEqual([{ kind: "waiting", transactionId, reason: "open_send" }]);
        await expectWaiting();
      });

      it("waits on a failed finality read and retries without clearing the move request", async () => {
        await revertedSend();
        chain.head = 110;
        chain.finalized = null;
        expect(await safeMoves()).toEqual([{ kind: "waiting", transactionId, reason: "check_failed" }]);
        await expectWaiting("check_failed");
        chain.finalized = 100;
        expect(await safeMoves()).toMatchObject([{ kind: "moved", transactionId }]);
      });

      it("also waits for a successful receipt with no RootSubmitted to become final", async () => {
        await revertedSend();
        chain.observation = receipt(100, BLOCK_A, "success", { rootSubmissions: [] });
        expect(await moves()).toEqual([{ kind: "waiting", transactionId, reason: "open_send" }]);
        await expectWaiting();
        chain.head = 102;
        expect(await moves()).toMatchObject([{ kind: "moved", transactionId }]);
      });

      it("follows the old-chain anchor if a shallow reverted send succeeds after a reorg", async () => {
        await revertedSend();
        chain.finalized = 99;
        expect(await safeMoves()).toEqual([{ kind: "waiting", transactionId, reason: "open_send" }]);
        chain.observation = receipt(101, BLOCK_B, "success", { contract: OLD_CONTRACT });
        chain.anchored = { root: ROOT, txHash: TX_HASH_2 };
        chain.anchoredOn = OLD_CONTRACT;
        chain.head = 103;
        chain.finalized = 101;
        expect(await safeMoves()).toEqual([{ kind: "refused_on_chain", transactionId, to: "submitted", contract: OLD_CONTRACT }]);
        expect(await rowOf()).toMatchObject({ chain_id: CHAIN_ID, tx_hash: TX_HASH_2, contract_address: OLD_CONTRACT, move_to_chain_id: null });
        expect((await audits()).map((event) => event.command)).toEqual(["anchor.batch.chain_move_refused"]);
      });

      it("keeps an unfinalized receipt blocking when another send is final and signer pending clears", async () => {
        await revertedSend();
        await settledSend(TX_HASH, "receipt");
        chain.observe = async (hash?: string) => hash === TX_HASH ? receipt(90, BLOCK_A, "reverted") : receipt(100, BLOCK_B, "reverted");
        chain.signerPending = true;
        expect(await moves()).toEqual([{ kind: "waiting", transactionId, reason: "signer_pending" }]);
        chain.signerPending = false;
        expect(await moves()).toEqual([{ kind: "waiting", transactionId, reason: "open_send" }]);
        await expectWaiting();
        chain.head = 102;
        expect(await moves()).toMatchObject([{ kind: "moved", transactionId }]);
      });
    });

    it("takes a request never checked before one that waited", async () => {
      await requested("failed");
      chain.signerPending = true;
      expect(await moves()).toMatchObject([{ kind: "waiting", transactionId }]);
      // A second request, made later but never checked.
      const laterBatch = randomUUID();
      const laterTransaction = randomUUID();
      await sql`
        INSERT INTO chain.anchor_batches (id, batch_id, merkle_root, manifest_hash, manifest_object_key, schema_version, record_count)
        VALUES (${laterBatch}, ${`0x${laterBatch.replace(/-/g, "").repeat(2)}`}, ${ROOT}, ${MANIFEST}, 'manifests/later.json', '1', 1)
      `;
      await sql`
        INSERT INTO chain.transactions (id, batch_id, intent_key, chain_id, state, move_to_chain_id, move_requested_at)
        VALUES (${laterTransaction}, ${laterBatch}, ${`anchor:later:${laterBatch}`}, ${CHAIN_ID}, 'failed', ${NEW_CHAIN}, now())
      `;
      expect((await moves()).map((o) => o.transactionId)).toEqual([laterTransaction, transactionId]);
    });

    it("goes on to the next request when one fails", async () => {
      await requested("failed");
      // What the chain answers for this batch cannot be stored: the row's own update fails.
      chain.anchoredBatch = async (batchId: string) =>
        batchId === batchExternalId ? { root: ROOT, txHash: "0xnot-a-hash" } : null;
      const otherBatch = randomUUID();
      const otherTransaction = randomUUID();
      await sql`
        INSERT INTO chain.anchor_batches (id, batch_id, merkle_root, manifest_hash, manifest_object_key, schema_version, record_count)
        VALUES (${otherBatch}, ${`0x${otherBatch.replace(/-/g, "").repeat(2)}`}, ${ROOT}, ${MANIFEST}, 'manifests/other.json', '1', 1)
      `;
      await sql`
        INSERT INTO chain.transactions (id, batch_id, intent_key, chain_id, state, move_to_chain_id, move_requested_at)
        VALUES (${otherTransaction}, ${otherBatch}, ${`anchor:other:${otherBatch}`}, ${CHAIN_ID}, 'failed', ${NEW_CHAIN}, now())
      `;
      expect(await moves()).toEqual([
        { kind: "waiting", transactionId, reason: "check_failed" },
        expect.objectContaining({ kind: "moved", transactionId: otherTransaction }),
      ]);
      expect(logs).toContainEqual(expect.objectContaining({ msg: "anchor.chain_move.failed", transactionId }));
      expect(await rowOf()).toMatchObject({ chain_id: CHAIN_ID, move_wait_reason: "check_failed" });
      await sql`UPDATE chain.transactions SET chain_id = ${CHAIN_ID}, contract_address = NULL WHERE id = ${otherTransaction}`;
    });

    it("leaves a row that changed between its check and the move", async () => {
      await requested("failed");
      // Touched while the chain was being asked, as a person or another process might.
      chain.anchoredBatch = async () => {
        await sql`UPDATE chain.transactions SET last_error = 'touched', updated_at = now() WHERE id = ${transactionId}`;
        return null;
      };
      expect(await moves()).toEqual([{ kind: "skipped", transactionId }]);
      expect(await rowOf()).toMatchObject({ chain_id: CHAIN_ID, move_to_chain_id: NEW_CHAIN, last_error: "touched" });
    });

    it("waits when the signer's pending count cannot be read", async () => {
      await requested("failed");
      chain.signerPendingError = new Error("rpc down");
      expect(await moves()).toEqual([{ kind: "waiting", transactionId, reason: "check_failed" }]);
      await unchangedRequest();
    });

    it("refuses, leaving the row for a person, when the intent is already on the requested chain", async () => {
      await requested("failed");
      await sql`
        INSERT INTO chain.transactions (id, intent_key, chain_id, state)
        VALUES (${randomUUID()}, ${`anchor:${batchExternalId}`}, ${NEW_CHAIN}, 'created')
      `;
      // The row's own failure and retry schedule, which the refusal must not overwrite.
      await sql`
        UPDATE chain.transactions
        SET chain_search_failed_since = '2026-01-01T00:00:00Z', retry_after = '2026-01-01T01:00:00Z'
        WHERE id = ${transactionId}
      `;
      try {
        expect(await moves()).toEqual([{ kind: "refused", transactionId, reason: "other_transaction" }]);
        expect(await rowOf()).toMatchObject({
          chain_id: CHAIN_ID, state: "failed", move_to_chain_id: null, move_requested_at: null,
          last_error: "boom",
          chain_search_failed_since: new Date("2026-01-01T00:00:00Z"),
          retry_after: new Date("2026-01-01T01:00:00Z"),
        });
        // The refusal is the audit event the batch list shows (`moveRefusal`).
        expect((await audits()).map((a) => [a.command, a.reason])).toEqual([
          ["anchor.batch.chain_move_refused", "other_transaction"],
        ]);
      } finally {
        await sql`DELETE FROM chain.transactions WHERE intent_key = ${`anchor:${batchExternalId}`} AND chain_id = ${NEW_CHAIN}`;
      }
    });

    it("skips a row another worker holds, and moves it on the next run", async () => {
      await requested("failed");
      const held = await sql.reserve();
      try {
        await held`BEGIN`;
        await held`SELECT 1 FROM chain.transactions WHERE id = ${transactionId} FOR UPDATE`;
        expect(await moves()).toEqual([{ kind: "skipped", transactionId }]);
      } finally {
        await held`ROLLBACK`;
        held.release();
      }
      expect(await moves()).toMatchObject([{ kind: "moved", transactionId }]);
    });

    it("leaves another chain's requests to that chain's worker", async () => {
      await requested("failed");
      await sql`UPDATE chain.transactions SET chain_id = 5611, contract_address = NULL WHERE id = ${transactionId}`;
      try {
        expect(await moves()).toEqual([]);
        expect(await rowOf()).toMatchObject({ chain_id: 5611, move_to_chain_id: NEW_CHAIN });
      } finally {
        await relocateFixture(CHAIN_ID);
      }
    });

    it.each([
      ["the configured contract", () => config.contractAddress],
      ["the contract the row recorded", () => OLD_CONTRACT],
    ])("waits, and does not move, when the node shows no code at %s", async (_case, contract) => {
      await requested("failed");
      chain.withoutCode.add(contract());
      expect(await moves()).toEqual([{ kind: "waiting", transactionId, reason: "check_failed" }]);
      await unchangedRequest();
      expect(await audits()).toEqual([]);
      expect(logs).toContainEqual(
        expect.objectContaining({ msg: "anchor.chain_move.waiting", reason: "check_failed", error: expect.stringContaining(contract()) }),
      );
    });

    it("does not move on a node that answers no code for every address", async () => {
      // An RPC node answering "0x" for everything: nothing is asked, so nothing says "absent".
      await requested("failed", null);
      chain.hasCode = async (address: string) => {
        chain.codeAsked.push(address.toLowerCase());
        return false;
      };
      expect(await moves()).toEqual([{ kind: "waiting", transactionId, reason: "check_failed" }]);
      expect(chain.anchoredAsked).toEqual([]);
      await unchangedRequest();
      expect(await audits()).toEqual([]);
    });

    /** A second batch and its row on this chain, failed with a move requested to `toChainId`. */
    async function anotherRequest(toChainId = NEW_CHAIN) {
      const otherBatch = randomUUID();
      const otherTransaction = randomUUID();
      await sql`
        INSERT INTO chain.anchor_batches (id, batch_id, merkle_root, manifest_hash, manifest_object_key, schema_version, record_count)
        VALUES (${otherBatch}, ${`0x${otherBatch.replace(/-/g, "").repeat(2)}`}, ${ROOT}, ${MANIFEST}, 'manifests/other.json', '1', 1)
      `;
      await sql`
        INSERT INTO chain.transactions (id, batch_id, intent_key, chain_id, state, move_to_chain_id, move_requested_at)
        VALUES (${otherTransaction}, ${otherBatch}, ${`anchor:other:${otherBatch}`}, ${CHAIN_ID}, 'failed', ${toChainId}, now() + interval '1 second')
      `;
      return otherTransaction;
    }

    it.each([
      ["the signer's pending count", "signer"],
      ["whether an address has code", "code"],
    ] as const)("asks %s again for the next request after a failed read", async (_case, read) => {
      await requested("failed");
      const otherTransaction = await anotherRequest();
      // One transient failure, then the node answers.
      if (read === "signer") {
        let calls = 0;
        chain.signerHasPendingTransactions = async () => {
          calls += 1;
          if (calls === 1) throw new Error("rpc hiccup");
          return false;
        };
      } else {
        const failOnce = new Set([config.contractAddress]);
        const hasCode = chain.hasCode.bind(chain);
        chain.hasCode = async (address: string) => {
          if (failOnce.delete(address.toLowerCase())) throw new Error("rpc hiccup");
          return hasCode(address);
        };
      }
      try {
        expect(await moves()).toEqual([
          { kind: "waiting", transactionId, reason: "check_failed" },
          expect.objectContaining({ kind: "moved", transactionId: otherTransaction }),
        ]);
      } finally {
        await sql`UPDATE chain.transactions SET chain_id = ${CHAIN_ID}, contract_address = NULL WHERE id = ${otherTransaction}`;
      }
    });

    it.each([
      ["a chain outside the supported list", 5611],
      ["a chain of another environment", 56],
    ])("refuses a request to %s without asking the chain, and leaves the row as it was", async (_case, toChainId) => {
      // The API refuses such a request; this one was written another way (an older release, by hand).
      await requested("failed");
      await sql`
        UPDATE chain.transactions
        SET move_to_chain_id = ${toChainId},
            chain_search_failed_since = '2026-01-01T00:00:00Z', retry_after = '2026-01-01T01:00:00Z'
        WHERE id = ${transactionId}
      `;
      const before = await rowOf();
      expect(await moves()).toEqual([{ kind: "refused", transactionId, reason: "target_not_allowed" }]);
      expect(chain.anchoredAsked).toEqual([]);
      expect(chain.codeAsked).toEqual([]);
      const after = await rowOf();
      expect(after).toEqual({
        ...before,
        move_to_chain_id: null, move_requested_at: null, move_checked_at: null, move_wait_reason: null,
        updated_at: expect.any(Date),
      });
      expect(await audits()).toEqual([
        expect.objectContaining({
          command: "anchor.batch.chain_move_refused",
          reason: "target_not_allowed",
          detail: expect.objectContaining({ fromChainId: CHAIN_ID, toChainId }),
        }),
      ]);
      expect(logs).toContainEqual(
        expect.objectContaining({ msg: "anchor.chain_move.refused", reason: "target_not_allowed", toChainId }),
      );
    });

    it("drops a request left on a row that went on, so a later failure does not move it", async () => {
      // An older API release resubmitted the row on this chain without knowing the request.
      await requested("failed");
      await sql`UPDATE chain.transactions SET state = 'created' WHERE id = ${transactionId}`;
      expect(await moves()).toEqual([{ kind: "refused", transactionId, reason: "not_movable" }]);
      expect(await rowOf()).toMatchObject({
        chain_id: CHAIN_ID, state: "created", move_to_chain_id: null, move_requested_at: null,
      });
      expect(await audits()).toEqual([
        expect.objectContaining({
          command: "anchor.batch.chain_move_refused",
          reason: "not_movable",
          detail: expect.objectContaining({ toChainId: NEW_CHAIN, result: "created" }),
        }),
      ]);
      expect(logs).toContainEqual(expect.objectContaining({ msg: "anchor.chain_move.refused", reason: "not_movable" }));
      // It fails again here: nobody asked to move that failure.
      await sql`UPDATE chain.transactions SET state = 'failed' WHERE id = ${transactionId}`;
      expect(await moves()).toEqual([]);
      expect(await rowOf()).toMatchObject({ chain_id: CHAIN_ID, state: "failed" });
    });

    it("does not keep the old chain in the drain warning for a request on a row that went on", async () => {
      // Mined after all and long past its watch: settled here, its request stale.
      await requested("dropped", OLD_CONTRACT, TX_HASH);
      await sql`
        UPDATE chain.transactions
        SET state = 'confirmed', block_number = 90, block_hash = ${BLOCK_A}, confirmations = 3,
            confirmed_at = now() - interval '3 days', reorg_watch_until = now() - interval '2 days'
        WHERE id = ${transactionId}
      `;
      const counted = async () =>
        (await otherChainsInFlight(sql, NEW_CHAIN, config.reorgWatchMs)).find((c) => c.chainId === CHAIN_ID)?.inFlight ?? 0;
      expect(await counted()).toBe(0);
      expect(await moves()).toEqual([{ kind: "refused", transactionId, reason: "not_movable" }]);
      expect(await rowOf()).toMatchObject({ state: "confirmed", move_to_chain_id: null });
    });

    it("keeps the old chain in the drain warning until its worker has carried the request out", async () => {
      await requested("failed");
      const counted = async () =>
        (await otherChainsInFlight(sql, NEW_CHAIN, config.reorgWatchMs)).find((c) => c.chainId === CHAIN_ID)?.inFlight ?? 0;
      // A failed row alone is settled; its request is not.
      expect(await counted()).toBe(1);
      await moves();
      expect(await counted()).toBe(0);
    });
  });

  it("reports another chain's open sends whatever their transaction's state", async () => {
    // A failed transaction is settled for proofs, but its send can still be mined: only a worker on
    // that chain settles the send and records the gas.
    await sql`UPDATE chain.transactions SET chain_id = 97, contract_address = NULL, state = 'failed' WHERE id = ${transactionId}`;
    await sql`
      INSERT INTO chain.anchor_sends (chain_id, tx_hash, transaction_id)
      VALUES (97, ${TX_HASH}, ${transactionId})
    `;
    try {
      expect(await otherChainsInFlight(sql, CHAIN_ID, 60_000)).toContainEqual({
        chainId: 97,
        inFlight: 0,
        openSends: 1,
      });

      // Settled: nothing left for that chain's worker.
      await sql`
        UPDATE chain.anchor_sends SET settled_at = now(), settled_reason = 'receipt'
        WHERE chain_id = 97 AND tx_hash = ${TX_HASH}
      `;
      expect((await otherChainsInFlight(sql, CHAIN_ID, 60_000)).map((c) => c.chainId)).not.toContain(97);
    } finally {
      await sql`DELETE FROM chain.anchor_sends WHERE transaction_id = ${transactionId}`;
      await relocateFixture(CHAIN_ID);
    }
  });

  it("backlog counts items needing human attention separately", async () => {
    chain.submitError = new Error("boom");
    await step();
    expect((await chainBacklog(sql, CHAIN_ID)).pending).toBe(1);

    chain.submitError = null;
    await step();
    chain.observation = receipt(100, BLOCK_A, "reverted");
    await step();

    const backlog = await chainBacklog(sql, CHAIN_ID);
    expect(backlog.needsAttention).toBe(1);
    expect(backlog.confirmed).toBe(0);
  });

  it("does not auto-recover when a confirmed transaction disappears", async () => {
    await step();
    chain.observation = receipt(100, BLOCK_A);
    chain.head = 102;
    await step();

    chain.observation = { kind: "unknown" };
    await step();

    // Silently reverting to created and resubmitting could submit the same root twice.
    expect((await stateOf()).state).toBe("reconciliation_required");
  });

  describe("daily gas cap (O1)", () => {
    /**
      * Seeds gas already burned.
     *
      * The daily cap is judged on the `chain.gas_spend` ledger, so the cap only means something once
      * we confirm a row lands there when the receipt arrives.
     */
    async function seedSpend(gasUsed: bigint, price: bigint, observedAt: string, chainId = CHAIN_ID) {
      const id = randomUUID();
      const txHash = `0x${id.replace(/-/g, "").repeat(2)}`;
      await sql`
        INSERT INTO chain.transactions (
          id, intent_key, chain_id, state, tx_hash, block_number, block_hash,
          submitted_at, gas_used, effective_gas_price
        ) VALUES (
          ${id}, ${`spent:${id}`}, ${chainId}, 'confirmed',
          ${txHash}, 90, ${BLOCK_A},
          ${sql.unsafe(observedAt)}, ${gasUsed.toString()}, ${price.toString()}
        )
      `;
      await sql`
        INSERT INTO chain.gas_spend (
          chain_id, tx_hash, transaction_id, gas_used, effective_gas_price, observed_at
        ) VALUES (
          ${chainId}, ${txHash}, ${id}, ${gasUsed.toString()}, ${price.toString()},
          ${sql.unsafe(observedAt)}
        )
      `;
      return id;
    }

    it("records the actual gas cost when the receipt arrives", async () => {
      await step();
      chain.observation = receipt(100, BLOCK_A);
      await step();

      const [row] = await sql<{ gas_used: string | null; effective_gas_price: string | null }[]>`
        SELECT gas_used, effective_gas_price FROM chain.transactions WHERE id = ${transactionId}
      `;
      expect(row!.gas_used).toBe(String(GAS_USED));
      expect(row!.effective_gas_price).toBe(GAS_PRICE.toString());
    });

    it("does not submit a new batch once gas burned today reaches the cap", async () => {
      await seedSpend(GAS_USED, GAS_PRICE, "now()");

      const result = await stepOnce(
        sql,
        chain,
        { ...config, dailySpendCapWei: RECEIPT_COST_WEI },
        log,
      );

      expect(result.reason).toBe("DAILY_SPEND_CAP_REACHED");
      expect(chain.submitted).toEqual([]);
      const row = await stateOf();
      expect(row.state).toBe("created");
      expect(row.last_error).toBe("DAILY_SPEND_CAP_REACHED");
    });

    it("gas burned by an earlier attempt still counts after a resubmission", async () => {
      // A reverted attempt burned gas. The operator resubmits; the API resets the row the same
      // way as below. That reset must not make the burned gas disappear from today's total.
      await step();
      chain.observation = receipt(100, BLOCK_A, "reverted");
      await step();
      expect((await stateOf()).state).toBe("reverted");

      await sql`
        UPDATE chain.transactions
        SET state = 'created', attempts = 0,
            tx_hash = NULL, block_number = NULL, block_hash = NULL,
            confirmations = 0, confirmed_at = NULL, submitted_at = NULL,
            last_error = 'resubmitted_from_reverted', updated_at = now()
        WHERE id = ${transactionId}
      `;

      const result = await stepOnce(
        sql,
        chain,
        { ...config, dailySpendCapWei: RECEIPT_COST_WEI },
        log,
      );

      expect(result.reason).toBe("DAILY_SPEND_CAP_REACHED");
      expect(chain.submitted).toHaveLength(1);
    });

    it("gas burned yesterday does not count toward today's cap", async () => {
      // The cap reopens daily. Counting cumulatively would block forever.
      await seedSpend(GAS_USED, GAS_PRICE, "now() - interval '2 days'");

      const result = await stepOnce(
        sql,
        chain,
        { ...config, dailySpendCapWei: RECEIPT_COST_WEI },
        log,
      );

      expect(result.to).toBe("submitted");
      expect(chain.submitted).toHaveLength(1);
    });

    describe("transactions still waiting for a receipt (in flight)", () => {
      /** The most one in-flight transaction can burn: gas limit × fee cap. */
      const IN_FLIGHT_MAX = config.gasLimit * config.feeCapWei;
      /** The most this send can burn at the 1 gwei quote. */
      const SEND_MAX = config.gasLimit * GAS_PRICE;

      async function insertCreated(): Promise<string> {
        const batch = randomUUID();
        const external = `0x${batch.replace(/-/g, "").repeat(2)}`;
        await sql`
          INSERT INTO chain.anchor_batches (
            id, batch_id, merkle_root, manifest_hash,
            manifest_object_key, schema_version, record_count
          ) VALUES (
            ${batch}, ${external}, ${ROOT}, ${MANIFEST}, 'manifests/second.json', '1', 2
          )
        `;
        const id = randomUUID();
        await sql`
          INSERT INTO chain.transactions (id, batch_id, intent_key, chain_id, state)
          VALUES (${id}, ${batch}, ${`anchor:${external}`}, ${CHAIN_ID}, 'created')
        `;
        return id;
      }

      async function insertInFlight(): Promise<{ id: string; txHash: string }> {
        const id = randomUUID();
        const txHash = `0x${id.replace(/-/g, "").repeat(2)}`;
        await sql`
          INSERT INTO chain.transactions (
            id, intent_key, chain_id, state, tx_hash, submitted_at
          ) VALUES (
            ${id}, ${`inflight:${id}`}, ${CHAIN_ID}, 'submitted', ${txHash}, now()
          )
        `;
        // Sent at the fee cap, so its most is gas limit × fee cap.
        await sql`
          INSERT INTO chain.anchor_sends (
            chain_id, tx_hash, transaction_id, signer, nonce, gas_limit, max_fee_per_gas
          ) VALUES (
            ${CHAIN_ID}, ${txHash}, ${id}, ${SIGNER}, 99,
            ${config.gasLimit.toString()}, ${config.feeCapWei.toString()}
          )
        `;
        return { id, txHash };
      }

      it("sends with the configured gas limit, so its most is bounded", async () => {
        await step();
        expect(chain.submitted[0]).toMatchObject({ gasLimit: config.gasLimit });
      });

      it("counts a sent transaction with no receipt yet at its most", async () => {
        await insertInFlight();

        const result = await stepOnce(
          sql,
          chain,
          { ...config, dailySpendCapWei: IN_FLIGHT_MAX + SEND_MAX - 1n },
          log,
        );

        expect(result.reason).toBe("DAILY_SPEND_CAP_REACHED");
        expect(chain.submitted).toEqual([]);
      });

      it("submits when the in-flight most and this send's most fit under the cap", async () => {
        await insertInFlight();

        const result = await stepOnce(
          sql,
          chain,
          { ...config, dailySpendCapWei: IN_FLIGHT_MAX + SEND_MAX },
          log,
        );

        expect(result.to).toBe("submitted");
      });

      it("counts it at its actual cost once its receipt is in the ledger", async () => {
        const inFlight = await insertInFlight();
        await sql`
          INSERT INTO chain.gas_spend (
            chain_id, tx_hash, transaction_id, gas_used, effective_gas_price
          ) VALUES (
            ${CHAIN_ID}, ${inFlight.txHash}, ${inFlight.id}, 
            ${GAS_USED.toString()}, ${GAS_PRICE.toString()}
          )
        `;

        const result = await stepOnce(
          sql,
          chain,
          { ...config, dailySpendCapWei: RECEIPT_COST_WEI + SEND_MAX },
          log,
        );

        expect(result.to).toBe("submitted");
      });

      it("two workers cannot both pass the check before either has recorded its send", async () => {
        // Each worker locks a different created row (SKIP LOCKED), so row locks alone let both
        // read the same spend and both send. The cap here fits exactly one send.
        await insertCreated();
        let releaseSend!: () => void;
        const sendGate = new Promise<void>((resolve) => {
          releaseSend = resolve;
        });
        let firstEntered!: () => void;
        const entered = new Promise<void>((resolve) => {
          firstEntered = resolve;
        });
        class GatedChain extends FakeChain {
          sends = 0;
          override async prepareSubmitRoot(input: SendRootInput): Promise<PreparedSend> {
            this.sends += 1;
            return { ...(await super.prepareSubmitRoot(input)), txHash: `0x${String(this.sends).padStart(64, "0")}` };
          }

          override async broadcast(prepared: PreparedSend): Promise<string> {
            this.submitted.push((prepared.raw as { input: unknown }).input);
            firstEntered();
            await sendGate;
            return prepared.txHash;
          }
        }
        const gated = new GatedChain();
        const capped = { ...config, dailySpendCapWei: SEND_MAX };

        const first = stepOnce(sql, gated, capped, log);
        await entered;
        const second = stepOnce(sql, gated, capped, log);
        // Give the second worker time to reach its send, were nothing holding it back.
        await new Promise((resolve) => setTimeout(resolve, 300));
        releaseSend();
        const results = await Promise.all([first, second]);

        expect(gated.submitted).toHaveLength(1);
        expect(results.map((result) => result.reason)).toContain("DAILY_SPEND_CAP_REACHED");
      });
    });

    describe("every send is in the send ledger until settled (fail-closed)", () => {
      // The cap must not open because a row's state moved on. Every hash this wallet signed counts
      // at its most until its receipt is recorded or its nonce is taken by another transaction.
      const SEND_MAX = config.gasLimit * GAS_PRICE;
      const capOne = { ...config, dailySpendCapWei: SEND_MAX };

      /** What `POST /anchor-batches/:id/resubmit` does to the row. */
      async function resubmitFrom(state: string) {
        await sql`UPDATE chain.transactions SET state = ${state} WHERE id = ${transactionId}`;
        await sql`
          UPDATE chain.transactions
          SET state = 'created', attempts = 0,
              tx_hash = NULL, block_number = NULL, block_hash = NULL,
              confirmations = 0, confirmed_at = NULL, submitted_at = NULL,
              last_error = ${`resubmitted_from_${state}`}, updated_at = now()
          WHERE id = ${transactionId}
        `;
      }

      async function ledger() {
        return sql<{ tx_hash: string; nonce: string | null; settled_reason: string | null }[]>`
          SELECT tx_hash, nonce::TEXT, settled_reason FROM chain.anchor_sends
          WHERE transaction_id = ${transactionId} ORDER BY sent_at, tx_hash
        `;
      }

      it("records the send with its nonce, gas limit and fee before it counts as sent", async () => {
        await step();

        const [row] = await sql<
          { tx_hash: string; signer: string; nonce: string; gas_limit: string; max_fee_per_gas: string }[]
        >`
          SELECT tx_hash, signer, nonce::TEXT, gas_limit::TEXT, max_fee_per_gas::TEXT
          FROM chain.anchor_sends WHERE transaction_id = ${transactionId}
        `;
        expect(row).toEqual({
          tx_hash: TX_HASH,
          signer: SIGNER,
          nonce: "0",
          gas_limit: config.gasLimit.toString(),
          max_fee_per_gas: chain.fee.toString(),
        });
      });

      it("keeps a failed broadcast in flight — it may have reached the network", async () => {
        chain.submitError = new Error("timeout");
        await step();

        expect(await ledger()).toEqual([{ tx_hash: TX_HASH, nonce: "0", settled_reason: null }]);
      });

      it("still counts an earlier hash after a resubmission cleared it from the row", async () => {
        await step();
        await resubmitFrom("dropped");

        const result = await stepOnce(sql, chain, capOne, log);

        expect(result.reason).toBe("DAILY_SPEND_CAP_REACHED");
        expect(chain.submitted).toHaveLength(1);
      });

      it("still counts a dropped send however long ago it was sent", async () => {
        await step();
        await sql`
          UPDATE chain.transactions
          SET state = 'dropped', submitted_at = now() - interval '3 days'
          WHERE id = ${transactionId}
        `;
        await resubmitFrom("dropped");
        chain.observation = { kind: "unknown" };

        const result = await stepOnce(sql, chain, capOne, log);

        expect(result.reason).toBe("DAILY_SPEND_CAP_REACHED");
      });

      it("records the receipt of an earlier hash after its row has moved on", async () => {
        await step();
        await resubmitFrom("dropped");
        chain.observation = receipt(100, BLOCK_A);

        await stepOnce(sql, chain, capOne, log);

        const [spend] = await sql<{ tx_hash: string }[]>`
          SELECT tx_hash FROM chain.gas_spend WHERE transaction_id = ${transactionId}
        `;
        expect(spend?.tx_hash).toBe(TX_HASH);
        expect((await ledger())[0]?.settled_reason).toBe("receipt");
      });

      it.each(["finality", "nonce"])("records mined receipts when the %s lookup fails", async (lookup) => {
        await step();
        await sql`UPDATE chain.transactions SET state = 'dropped' WHERE id = ${transactionId}`;
        chain.observation = receipt(100, BLOCK_A, "success", { l1Fee: 17n });
        chain.finalized = lookup === "finality" ? null : 100;
        chain.confirmedNonceError = lookup === "nonce" ? new Error("nonce RPC unavailable") : null;

        await stepOnce(sql, chain, { ...config, finalityTag: "safe" }, log);

        expect((await ledger())[0]?.settled_reason).toBe("receipt");
        const [spend] = await sql`SELECT gas_used::TEXT, effective_gas_price::TEXT, l1_fee::TEXT
          FROM chain.gas_spend WHERE tx_hash = ${TX_HASH}`;
        expect(spend).toEqual({ gas_used: GAS_USED.toString(), effective_gas_price: GAS_PRICE.toString(), l1_fee: "17" });
        expect((await stateOf()).last_error).toBe("mined_after_drop");
      });

      it("keeps an unreceipted send open while finality is unavailable, then settles at the safe head", async () => {
        await step();
        await sql`UPDATE chain.transactions SET state = 'dropped' WHERE id = ${transactionId}`;
        chain.observation = { kind: "unknown" };
        chain.confirmedNonceValue = 1;
        chain.finalized = null;
        const safe = { ...config, finalityTag: "safe" as const };
        await stepOnce(sql, chain, safe, log);
        expect((await ledger())[0]?.settled_reason).toBeNull();
        expect(chain.confirmedNonceAt).toEqual([]);
        chain.finalized = 90;
        await stepOnce(sql, chain, safe, log);
        expect((await ledger())[0]?.settled_reason).toBe("nonce_consumed");
        expect(chain.confirmedNonceAt).toEqual([90]);
      });

      it("settles a send whose nonce another transaction took, confirmed at depth", async () => {
        await step();
        await resubmitFrom("dropped");
        chain.observation = { kind: "unknown" };
        chain.confirmedNonceValue = 1;
        chain.hashes = [TX_HASH_2];

        const result = await stepOnce(sql, chain, capOne, log);

        // Asked at the block `confirmationDepth` deep, so a reorg cannot hand the nonce back.
        expect(chain.confirmedNonceAt).toContain(chain.head - config.confirmationDepth + 1);
        expect((await ledger())[0]?.settled_reason).toBe("nonce_consumed");
        expect(result.to).toBe("submitted");
      });

      it("does not settle by nonce while the nonce is still free at depth", async () => {
        await step();
        await resubmitFrom("dropped");
        chain.observation = { kind: "unknown" };
        chain.confirmedNonceValue = 0;

        const result = await stepOnce(sql, chain, capOne, log);

        expect((await ledger())[0]?.settled_reason).toBeNull();
        expect(result.reason).toBe("DAILY_SPEND_CAP_REACHED");
      });

      it("settles by receipt, not by nonce, when its own transaction took the nonce", async () => {
        await step();
        await resubmitFrom("dropped");
        chain.observation = receipt(100, BLOCK_A);
        chain.confirmedNonceValue = 1;

        await stepOnce(sql, chain, capOne, log);

        expect((await ledger())[0]?.settled_reason).toBe("receipt");
      });

      it("keeps the send in flight when the chain cannot be asked", async () => {
        await step();
        await resubmitFrom("dropped");
        chain.observeError = new Error("rpc unavailable");
        chain.confirmedNonceValue = 1;

        const result = await stepOnce(sql, chain, capOne, log);

        expect((await ledger())[0]?.settled_reason).toBeNull();
        expect(result.reason).toBe("DAILY_SPEND_CAP_REACHED");
      });

      it("does not broadcast when the send cannot be written to the ledger", async () => {
        // An invalid hash fails the ledger's CHECK — any failure to commit the row will do.
        chain.hashes = ["0xnot-a-hash"];

        const result = await step();

        expect(chain.submitted).toEqual([]);
        expect(result.reason).toBe("send_ledger_failed");
        const row = await stateOf();
        expect(row.state).toBe("created");
        expect(row.last_error).toContain("send_ledger_failed");
      });

      it("waits when the block gas limit for an unbounded send cannot be read", async () => {
        await sql`
          INSERT INTO chain.anchor_sends (chain_id, tx_hash, transaction_id)
          VALUES (${CHAIN_ID}, ${TX_HASH_2}, ${transactionId})
        `;
        chain.observation = { kind: "unknown" };
        chain.blockGasLimitError = new Error("rpc unavailable");

        const result = await step();

        expect(result.reason).toBe("block_gas_limit_failed");
        expect(chain.submitted).toEqual([]);
      });

      it("counts a send recorded without a gas limit at the block gas limit", async () => {
        // Sent before every send carried a fixed gas limit: its most is bounded only by the block.
        await sql`
          INSERT INTO chain.anchor_sends (chain_id, tx_hash, transaction_id)
          VALUES (${CHAIN_ID}, ${TX_HASH_2}, ${transactionId})
        `;
        chain.observation = { kind: "unknown" };
        const legacyMax = chain.blockGasLimitValue * config.feeCapWei;

        const blocked = await stepOnce(
          sql,
          chain,
          { ...config, dailySpendCapWei: legacyMax + SEND_MAX - 1n },
          log,
        );
        expect(blocked.reason).toBe("DAILY_SPEND_CAP_REACHED");

        const allowed = await stepOnce(
          sql,
          chain,
          { ...config, dailySpendCapWei: legacyMax + SEND_MAX },
          log,
        );
        expect(allowed.to).toBe("submitted");
      });
    });

    describe("a dropped transaction that is mined later", () => {
      // `dropped` means "the node no longer knows it", not "it will never be mined". Another node
      // can still hold and mine it; its gas then leaves the wallet and must reach the ledger.
      async function dropIt() {
        await step();
        await sql`
          UPDATE chain.transactions SET submitted_at = now() - interval '2 minutes'
          WHERE id = ${transactionId}
        `;
        chain.observation = { kind: "unknown" };
        await step();
        expect((await stateOf()).state).toBe("dropped");
      }

      async function ledgerRows() {
        return sql<{ tx_hash: string; gas_used: string }[]>`
          SELECT tx_hash, gas_used::TEXT FROM chain.gas_spend WHERE transaction_id = ${transactionId}
        `;
      }

      it("records its gas in the ledger", async () => {
        await dropIt();
        chain.observation = receipt(100, BLOCK_A);

        await step();

        expect(await ledgerRows()).toEqual([{ tx_hash: TX_HASH, gas_used: String(GAS_USED) }]);
        // Still a human's call: the state stays dropped, the row says why it needs a look.
        const row = await stateOf();
        expect(row.state).toBe("dropped");
        expect(row.last_error).toBe("mined_after_drop");
      });

      it("counts it once, however often it is seen again", async () => {
        await dropIt();
        chain.observation = receipt(100, BLOCK_A);
        await step();
        await step();
        await step();

        expect(await ledgerRows()).toHaveLength(1);
      });

      it("keeps watching it however long ago it was sent", async () => {
        // No watch window: a window is a time after which the cap stops counting a send that
        // can still be mined.
        await dropIt();
        await sql`
          UPDATE chain.transactions SET submitted_at = now() - interval '3 days'
          WHERE id = ${transactionId}
        `;
        chain.observation = receipt(100, BLOCK_A);

        await step();

        expect(await ledgerRows()).toHaveLength(1);
      });

      it("does not starve a created transaction", async () => {
        await dropIt();
        const otherBatch = randomUUID();
        const otherExternal = `0x${otherBatch.replace(/-/g, "").repeat(2)}`;
        await sql`
          INSERT INTO chain.anchor_batches (
            id, batch_id, merkle_root, manifest_hash,
            manifest_object_key, schema_version, record_count
          ) VALUES (
            ${otherBatch}, ${otherExternal}, ${ROOT}, ${MANIFEST},
            'manifests/other.json', '1', 2
          )
        `;
        const otherTx = randomUUID();
        await sql`
          INSERT INTO chain.transactions (id, batch_id, intent_key, chain_id, state)
          VALUES (${otherTx}, ${otherBatch}, ${`anchor:${otherExternal}`}, ${CHAIN_ID}, 'created')
        `;

        const result = await step();

        expect(result.transactionId).toBe(otherTx);
      });
    });

    it("does not count gas burned on another chain", async () => {
      // The cap guards one wallet per chain. Mixing chains would let one chain's usage halt the
      // other.
      await seedSpend(GAS_USED * 100n, GAS_PRICE, "now()", CHAIN_ID + 1);

      const result = await stepOnce(
        sql,
        chain,
        { ...config, dailySpendCapWei: RECEIPT_COST_WEI },
        log,
      );

      expect(result.to).toBe("submitted");
    });
  });

  describe("L1 data fee on OP-stack chains (opBNB)", () => {
    /** An L1 fee large enough that leaving it out changes the day's total visibly. */
    const L1_FEE = 70_000_000_000_000n;

    it("records the receipt's L1 data fee and counts it in today's spend", async () => {
      await step();
      chain.observation = receipt(100, BLOCK_A, "success", { l1Fee: L1_FEE });
      await step();

      const [row] = await sql<{ l1_fee: string }[]>`
        SELECT l1_fee::TEXT FROM chain.gas_spend WHERE tx_hash = ${TX_HASH}
      `;
      expect(row!.l1_fee).toBe(L1_FEE.toString());
      expect(await spentTodayWei(sql, CHAIN_ID)).toBe(RECEIPT_COST_WEI + L1_FEE);
    });

    it("reserves the quoted L1 fee for a send in flight, priced on what was signed", async () => {
      chain.l1Fee = L1_FEE;
      await step();

      // Quoted for the exact input that was then signed and sent.
      expect(chain.l1FeeInputs).toEqual(chain.submitted);
      const [send] = await sql<{ l1_fee_bound: string }[]>`
        SELECT l1_fee_bound::TEXT FROM chain.anchor_sends WHERE tx_hash = ${TX_HASH}
      `;
      expect(send!.l1_fee_bound).toBe(L1_FEE.toString());
      expect((await inFlightSends(sql, CHAIN_ID, config.feeCapWei)).boundedWei).toBe(
        config.gasLimit * chain.fee + L1_FEE,
      );
    });

    it("blocks a send whose L1 fee would carry the day past the cap", async () => {
      // Gas limit × the 1 gwei quote fills the cap exactly; one wei of L1 fee is over it.
      const cap = { ...config, dailySpendCapWei: config.gasLimit * chain.fee };
      chain.l1Fee = 1n;
      expect((await stepOnce(sql, chain, cap, log)).reason).toBe("DAILY_SPEND_CAP_REACHED");
      expect(chain.submitted).toEqual([]);

      chain.l1Fee = 0n;
      expect((await stepOnce(sql, chain, cap, log)).to).toBe("submitted");
    });

    it("preserves retry headroom after a receipt has already spent one wei", async () => {
      chain.l1Fee = L1_FEE;
      chain.fee = config.feeCapWei;
      await sql`
        INSERT INTO chain.gas_spend (chain_id, tx_hash, transaction_id, gas_used, effective_gas_price)
        VALUES (${CHAIN_ID}, ${`0x${"77".repeat(32)}`}, ${transactionId}, 1, 1)
      `;
      const capped = { ...config, dailySpendCapWei: 2n * (config.gasLimit * config.feeCapWei + L1_FEE) };
      const blocked = await stepOnce(sql, chain, capped, log);
      expect(blocked).toMatchObject({ reason: "DAILY_SPEND_CAP_TOO_LOW_FOR_RETRY", waiting: true });
      expect(chain.submitted).toEqual([]);
      expect(await sql`SELECT 1 FROM chain.anchor_sends WHERE transaction_id = ${transactionId}`).toHaveLength(0);
    });

    it.each(["same nonce", "another nonce", "another signer", "another transaction"])(
      "uses only an existing reservation for the prepared identity: %s",
      async (identity) => {
        chain.l1Fee = L1_FEE;
        chain.fee = config.feeCapWei;
        const reserve = config.gasLimit * config.feeCapWei + L1_FEE;
        let owner = transactionId;
        if (identity === "another transaction") {
          owner = randomUUID();
          await sql`
            INSERT INTO chain.transactions (id, batch_id, intent_key, chain_id, state)
            VALUES (${owner}, ${batchRowId}, ${`other:${owner}`}, ${CHAIN_ID}, 'failed')
          `;
        }
        await sql`
          INSERT INTO chain.anchor_sends (
            chain_id, tx_hash, transaction_id, signer, nonce,
            gas_limit, max_fee_per_gas, l1_fee_bound
          ) VALUES (
            ${CHAIN_ID}, ${TX_HASH_2}, ${owner}, 
            ${identity === "another signer" ? `0x${"6b".repeat(20)}` : SIGNER},
            ${identity === "another nonce" ? 1 : 0},
            ${config.gasLimit.toString()}, ${config.feeCapWei.toString()}, ${L1_FEE.toString()}
          )
        `;
        const result = await stepOnce(sql, chain, { ...config, dailySpendCapWei: 2n * reserve }, log);
        if (identity === "same nonce") {
          expect(result.to).toBe("submitted");
          expect(chain.submitted).toHaveLength(1);
        } else {
          expect(result).toMatchObject({ reason: "DAILY_SPEND_CAP_TOO_LOW_FOR_RETRY", waiting: true });
          expect(chain.submitted).toHaveLength(0);
          expect((await stateOf()).attempts).toBe(0);
        }
        const [prior] = await sql`SELECT settled_at FROM chain.anchor_sends WHERE tx_hash = ${TX_HASH_2}`;
        expect(prior!.settled_at).toBeNull();
      },
    );

    it.each(["settled", "receipted"])("ignores a %s reservation as retry credit", async (status) => {
      chain.l1Fee = L1_FEE;
      chain.fee = config.feeCapWei;
      const reserve = config.gasLimit * config.feeCapWei + L1_FEE;
      for (const [hash, signer] of [[TX_HASH_2, SIGNER], [`0x${"77".repeat(32)}`, `0x${"6b".repeat(20)}`]]) {
        await sql`
          INSERT INTO chain.anchor_sends (
            chain_id, tx_hash, transaction_id, signer, nonce,
            gas_limit, max_fee_per_gas, l1_fee_bound
          ) VALUES (
            ${CHAIN_ID}, ${hash!}, ${transactionId}, ${signer!}, 0,
            ${config.gasLimit.toString()}, ${config.feeCapWei.toString()}, ${L1_FEE.toString()}
          )
        `;
      }
      if (status === "settled") {
        await sql`UPDATE chain.anchor_sends SET settled_at = now(), settled_reason = 'operator' WHERE tx_hash = ${TX_HASH_2}`;
      } else {
        await sql`
          INSERT INTO chain.gas_spend (chain_id, tx_hash, transaction_id, gas_used, effective_gas_price)
          VALUES (${CHAIN_ID}, ${TX_HASH_2}, ${transactionId}, 1, 1)
        `;
      }
      const cap = 2n * reserve + (status === "receipted" ? 1n : 0n);
      const result = await stepOnce(sql, chain, { ...config, dailySpendCapWei: cap }, log);
      expect(result).toMatchObject({ reason: "DAILY_SPEND_CAP_TOO_LOW_FOR_RETRY", waiting: true });
      expect(chain.submitted).toHaveLength(0);
      expect((await stateOf()).attempts).toBe(0);
    });

    it("requires retry room including L1 fees before admitting the first broadcast", async () => {
      chain.l1Fee = L1_FEE;
      const gasOnlyMinimum = 2n * config.gasLimit * config.feeCapWei;
      const capped = { ...config, dailySpendCapWei: gasOnlyMinimum };

      const blocked = await stepOnce(sql, chain, capped, log);

      expect(blocked).toMatchObject({ reason: "DAILY_SPEND_CAP_TOO_LOW_FOR_RETRY", waiting: true });
      expect(chain.nextNonce).toBe(0);
      expect(await sql`SELECT 1 FROM chain.anchor_sends WHERE transaction_id = ${transactionId}`).toHaveLength(0);

      // At the inclusive minimum a failed broadcast keeps its reservation, yet a replacement
      // at the configured gas ceiling can still reuse its free nonce.
      capped.dailySpendCapWei += 2n * L1_FEE;
      chain.fee = config.feeCapWei;
      chain.hashes = [TX_HASH, TX_HASH_2];
      chain.submitError = new Error("broadcast rejected before reaching the network");
      expect((await stepOnce(sql, chain, capped, log)).reason).toBe("submit_failed");
      expect((await inFlightSends(sql, CHAIN_ID, config.feeCapWei)).boundedWei).toBe(
        config.gasLimit * config.feeCapWei + L1_FEE,
      );

      chain.submitError = null;
      expect((await stepOnce(sql, chain, capped, log)).to).toBe("submitted");
      const sends = await sql<{ nonce: string; settled_at: Date | null }[]>`
        SELECT nonce::TEXT, settled_at FROM chain.anchor_sends
        WHERE transaction_id = ${transactionId}
      `;
      expect(sends).toHaveLength(2);
      expect(sends.every((send) => send.nonce === "0" && send.settled_at === null)).toBe(true);
    });

    it("waits with a recorded reason when the L1 fee cannot be quoted, and does not send", async () => {
      chain.l1Fee = new Error("oracle unavailable");
      const result = await step();

      expect(result).toMatchObject({ reason: "l1_fee_estimate_failed", waiting: true });
      expect(chain.submitted).toEqual([]);
      const row = await stateOf();
      expect(row.state).toBe("created");
      expect(row.last_error).toMatch(/^l1_fee_estimate_failed: /);
      const sends = await sql`SELECT 1 FROM chain.anchor_sends WHERE transaction_id = ${transactionId}`;
      expect(sends).toHaveLength(0);
    });

    it("does not price the L1 fee for a Safe proposal, which this wallet does not pay", async () => {
      chain.l1Fee = new Error("oracle unavailable");
      const result = await stepOnce(sql, chain, safeConfigOf(), log, fakeSafe());

      expect(result.to).toBe("proposed");
      expect(chain.l1FeeInputs).toEqual([]);
    });
  });

  describe("a successful receipt confirms only if it stored the root", () => {
    it("hands a receipt with no RootSubmitted to a person instead of confirming it", async () => {
      await step();
      chain.observation = receipt(100, BLOCK_A, "success", { rootSubmissions: [] });
      chain.head = 102;
      const result = await step();

      expect(result).toMatchObject({
        to: "reconciliation_required",
        reason: "receipt_without_root_submitted",
      });
      const row = await stateOf();
      expect(row.state).toBe("reconciliation_required");
      expect(row.confirmed_at).toBeNull();
      // Its gas was burned all the same.
      const spent = await sql`SELECT 1 FROM chain.gas_spend WHERE tx_hash = ${TX_HASH}`;
      expect(spent).toHaveLength(1);
    });

    it.each([
      ["another root", () => [{ batchId: caseBatchId, root: `0x${"99".repeat(32)}` }]],
      ["another batch", () => [{ batchId: `0x${"98".repeat(32)}`, root: ROOT }]],
    ])("does not confirm a RootSubmitted for %s", async (_label, logs) => {
      await step();
      chain.observation = receipt(100, BLOCK_A, "success", { rootSubmissions: logs() });
      chain.head = 102;
      await step();

      expect((await stateOf()).state).toBe("reconciliation_required");
    });

    it("follows another transaction that stored the batch", async () => {
      await step();
      chain.observation = receipt(100, BLOCK_A, "success", { rootSubmissions: [] });
      chain.anchored = { root: ROOT, txHash: TX_HASH_2 };
      const result = await step();

      expect(result).toMatchObject({ to: "submitted", reason: "anchored_by_another_transaction" });
      const row = await stateOf();
      expect(row.tx_hash).toBe(TX_HASH_2);
      expect(row.last_error).toBe("anchored_by_another_transaction");
    });

    it("waits instead of handing it to a person when the search for another transaction fails", async () => {
      // A rate-limited log search is not "no other transaction stored it".
      await step();
      chain.observation = receipt(100, BLOCK_A, "success", { rootSubmissions: [] });
      chain.anchoredError = new Error("RootSubmitted search incomplete");
      const result = await step();

      expect(result).toMatchObject({
        to: "submitted",
        reason: "anchored_elsewhere_check_failed",
        waiting: true,
      });
      expect(await stateOf()).toMatchObject({ state: "submitted" });
      expect((await stateOf()).last_error).toMatch(/^anchored_elsewhere_check_failed: .*search incomplete/);

      chain.anchoredError = null;
      chain.anchored = { root: ROOT, txHash: TX_HASH_2 };
      expect(await step()).toMatchObject({ to: "submitted", reason: "anchored_by_another_transaction" });
    });

    it("does not confirm a Safe execution whose inner call failed", async () => {
      // Safe's execTransaction succeeds and emits ExecutionFailure when the inner call reverts.
      const executedHash = `0x${"7c".repeat(32)}`;
      const safe = fakeSafe({
        async status() {
          return { kind: "executed", transactionHash: executedHash };
        },
      });
      await stepOnce(sql, chain, safeConfigOf(), log, safe);
      await stepOnce(sql, chain, safeConfigOf(), log, safe);
      expect((await stateOf()).state).toBe("submitted");

      chain.observation = receipt(100, BLOCK_A, "success", { rootSubmissions: [] });
      chain.head = 102;
      await stepOnce(sql, chain, safeConfigOf(), log, safe);

      const row = await stateOf();
      expect(row.state).toBe("reconciliation_required");
      expect(row.last_error).toBe("receipt_without_root_submitted");
    });
  });

  describe("a hashed row is judged against the contract recorded with its hash", () => {
    const moved = { ...config, contractAddress: NEXT_CONTRACT };

    it("keeps a confirmed row confirmed when rechecked after the configuration moved", async () => {
      await step();
      chain.observation = receipt(100, BLOCK_A);
      chain.head = 102;
      await step();
      expect((await stateOf()).state).toBe("confirmed");

      // Inside the reorg watch, the worker now configured for the next contract version.
      chain.head = 110;
      const result = await stepOnce(sql, chain, moved, log);

      expect(result).toMatchObject({ from: "confirmed", to: "confirmed" });
      expect(await stateOf()).toMatchObject({ state: "confirmed", last_error: null });
      expect(await contractOf()).toBe(config.contractAddress);
    });

    it("still refuses the old contract's event for a row recorded against the new one", async () => {
      // Contrast: the stored contract decides, in both directions.
      await stepOnce(sql, chain, moved, log);
      expect(await contractOf()).toBe(NEXT_CONTRACT);
      chain.observation = receipt(100, BLOCK_A, "success", { contract: config.contractAddress });
      chain.head = 102;
      await stepOnce(sql, chain, moved, log);

      expect(await stateOf()).toMatchObject({
        state: "reconciliation_required",
        last_error: "receipt_without_root_submitted",
      });
    });

    it("confirms a Safe proposal for the old contract executed after the switch", async () => {
      const executedHash = `0x${"7e".repeat(32)}`;
      let executed = false;
      const safe = fakeSafe({
        async status() {
          return executed
            ? { kind: "executed", transactionHash: executedHash }
            : { kind: "pending", confirmations: 1, threshold: 3 };
        },
      });
      await stepOnce(sql, chain, safeConfigOf(), log, safe);

      executed = true;
      const safeMoved = { ...safeConfigOf(), contractAddress: NEXT_CONTRACT };
      await stepOnce(sql, chain, safeMoved, log, safe);
      expect(await contractOf()).toBe(config.contractAddress);

      // The owners' execution called the proposal's target, so its RootSubmitted is from there.
      chain.observation = receipt(100, BLOCK_A, "success", { contract: config.contractAddress });
      chain.head = 102;
      await stepOnce(sql, chain, safeMoved, log, safe);

      expect(await stateOf()).toMatchObject({ state: "confirmed", tx_hash: executedHash });
    });

    it("falls back to the configured contract for a row recorded without one", async () => {
      // Hashed before the worker recorded the contract: only the configuration says where.
      await sql`
        UPDATE chain.transactions
        SET state = 'submitted', tx_hash = ${TX_HASH}, submitted_at = now()
        WHERE id = ${transactionId}
      `;
      chain.observation = receipt(100, BLOCK_A);
      chain.head = 102;
      await step();
      expect((await stateOf()).state).toBe("confirmed");
      expect(await contractOf()).toBeNull();
    });

    it("judges a row recorded without one by the configuration, so a moved one does not match", async () => {
      await sql`
        UPDATE chain.transactions
        SET state = 'submitted', tx_hash = ${TX_HASH}, submitted_at = now()
        WHERE id = ${transactionId}
      `;
      chain.observation = receipt(100, BLOCK_A);
      chain.head = 102;
      await stepOnce(sql, chain, moved, log);

      expect((await stateOf()).state).toBe("reconciliation_required");
    });

    it("asks the configured contract before a new send", async () => {
      await stepOnce(sql, chain, moved, log);
      expect(chain.anchoredAsked).toEqual([NEXT_CONTRACT]);
    });
  });

  describe("a chain search that keeps failing", () => {
    const retrying = { ...config, chainSearchRetryMs: 60_000 };

    async function scheduleOf() {
      const [row] = await sql<
        { chain_search_failed_since: Date | null; retry_after: Date | null; attempts: number }[]
      >`
        SELECT chain_search_failed_since, retry_after, attempts
        FROM chain.transactions WHERE id = ${transactionId}
      `;
      return row!;
    }
    /** Moves the start of the failure run back, as if searches had failed for that long. */
    async function failingFor(ms: number) {
      await sql`
        UPDATE chain.transactions
        SET chain_search_failed_since = now() - ${`${ms} milliseconds`}::interval
        WHERE id = ${transactionId}
      `;
    }

    it("hands a batch whose search never finishes to a person once the bound has passed", async () => {
      chain.anchoredError = new Error("RootSubmitted search incomplete");
      const first = await step();
      expect(first).toMatchObject({ to: "created", reason: "reconciliation_check_failed", waiting: true });
      expect((await scheduleOf()).chain_search_failed_since).toBeInstanceOf(Date);

      // Still failing, inside the bound: it keeps waiting, and no attempt is spent.
      await failingFor(config.chainSearchGiveUpMs - 60_000);
      expect(await step()).toMatchObject({ to: "created", waiting: true });

      // Still failing past the bound: a person looks, and the row leaves the queue.
      await failingFor(config.chainSearchGiveUpMs + 1);
      const gaveUp = await step();
      expect(gaveUp).toMatchObject({ to: "reconciliation_required", reason: "chain_search_unavailable" });
      expect((await stateOf()).last_error).toMatch(/^chain_search_unavailable: .*search incomplete/);
      expect(await scheduleOf()).toMatchObject({
        chain_search_failed_since: null,
        retry_after: null,
        attempts: 0,
      });
      expect(chain.submitted).toHaveLength(0);
      expect((await chainBacklog(sql, CHAIN_ID)).needsAttention).toBe(1);
      expect(await step()).toMatchObject({ handled: false });
    });

    it("gives up the same way on a followed transaction whose search never finishes", async () => {
      await step();
      chain.observation = receipt(100, BLOCK_A, "reverted");
      chain.anchoredError = new Error("429 Too Many Requests");
      expect(await step()).toMatchObject({ reason: "duplicate_check_failed", waiting: true });
      await failingFor(config.chainSearchGiveUpMs + 1);
      expect(await step()).toMatchObject({ to: "reconciliation_required", reason: "chain_search_unavailable" });
    });

    async function confirmedWithFailedSearch() {
      await step();
      chain.observation = receipt(100, BLOCK_A);
      chain.head = 102;
      expect(await step()).toMatchObject({ to: "confirmed" });
      chain.observation = receipt(100, BLOCK_A, "success", { rootSubmissions: [] });
      chain.anchoredError = new Error("RootSubmitted search incomplete");
      expect(await stepOnce(sql, chain, retrying, log)).toMatchObject({ reason: "anchored_elsewhere_check_failed" });
      await sql`UPDATE chain.transactions SET confirmed_at = now() - interval '2 hours',
        retry_after = now(), updated_at = now() - interval '1 minute' WHERE id = ${transactionId}`;
    }

    it("keeps a failed confirmed search eligible after its reorg watch and escalates at the limit", async () => {
      await confirmedWithFailedSearch();
      const result = await stepOnce(sql, chain, retrying, log);
      expect(result).toMatchObject({ transactionId, to: "confirmed", reason: "anchored_elsewhere_check_failed" });
      const asked = chain.anchoredAsked.length;
      expect(await stepOnce(sql, chain, retrying, log)).toMatchObject({ handled: false });
      expect(chain.anchoredAsked).toHaveLength(asked);
      await failingFor(config.chainSearchGiveUpMs + 1);
      await sql`UPDATE chain.transactions SET retry_after = now() WHERE id = ${transactionId}`;
      expect(await stepOnce(sql, chain, retrying, log)).toMatchObject({
        to: "reconciliation_required", reason: "chain_search_unavailable",
      });
      expect(await scheduleOf()).toMatchObject({ chain_search_failed_since: null, retry_after: null });
    });

    it("clears the search when a complete receipt recovers, then stops watching the expired confirmation", async () => {
      await confirmedWithFailedSearch();
      chain.observation = receipt(100, BLOCK_A);
      expect(await stepOnce(sql, chain, retrying, log)).toMatchObject({ transactionId, to: "confirmed" });
      expect(await scheduleOf()).toMatchObject({ chain_search_failed_since: null, retry_after: null });
      expect(await stepOnce(sql, chain, retrying, log)).toMatchObject({ handled: false });
    });

    it.each(["unchanged", "changed"])("keeps recovered %s receipts eligible until finality succeeds", async (block) => {
      await confirmedWithFailedSearch();
      chain.observation = block === "changed" ? receipt(101, BLOCK_B) : receipt(100, BLOCK_A);
      chain.finalized = null;
      const safe = { ...retrying, finalityTag: "safe" as const };

      expect(await stepOnce(sql, chain, safe, log)).toMatchObject({
        transactionId, to: "confirmed", reason: "finality_read_failed", waiting: true,
      });
      expect((await scheduleOf()).chain_search_failed_since).toBeNull();
      expect((await scheduleOf()).retry_after).toBeInstanceOf(Date);
      const [unchanged] = await sql`SELECT state, block_hash FROM chain.transactions WHERE id = ${transactionId}`;
      expect(unchanged).toMatchObject({ state: "confirmed", block_hash: BLOCK_A });

      // Still claimable after the failed finality read, even outside the reorg watch.
      chain.finalized = 100;
      await sql`UPDATE chain.transactions SET retry_after = now() WHERE id = ${transactionId}`;
      expect(await stepOnce(sql, chain, safe, log)).toMatchObject({
        transactionId, to: block === "changed" ? "included" : "confirmed",
      });
      expect(await scheduleOf()).toMatchObject({ chain_search_failed_since: null, retry_after: null });
      const reorgs = await sql`SELECT previous_block_hash FROM chain.reorg_events WHERE transaction_id = ${transactionId}`;
      expect(reorgs).toHaveLength(block === "changed" ? 1 : 0);
      if (block === "changed") {
        expect(reorgs[0]).toMatchObject({ previous_block_hash: BLOCK_A });
        const [updated] = await sql`SELECT state, block_hash FROM chain.transactions WHERE id = ${transactionId}`;
        expect(updated).toMatchObject({ state: "included", block_hash: BLOCK_B });
      } else {
        expect(await stepOnce(sql, chain, safe, log)).toMatchObject({ handled: false });
      }
    });

    it("keeps a recovered reverted receipt eligible until its finality/state processing succeeds", async () => {
      await confirmedWithFailedSearch();
      chain.observation = receipt(101, BLOCK_B, "reverted");
      chain.anchoredError = null;
      chain.anchored = null;
      chain.finalized = null;
      const safe = { ...retrying, finalityTag: "safe" as const };
      expect(await stepOnce(sql, chain, safe, log)).toMatchObject({ reason: "finality_read_failed" });
      expect((await scheduleOf()).chain_search_failed_since).toBeNull();
      expect((await scheduleOf()).retry_after).toBeInstanceOf(Date);
      chain.finalized = 101;
      await sql`UPDATE chain.transactions SET retry_after = now() WHERE id = ${transactionId}`;
      expect(await stepOnce(sql, chain, safe, log)).toMatchObject({ transactionId, to: "reverted" });
      expect(await scheduleOf()).toMatchObject({ chain_search_failed_since: null, retry_after: null });
      expect(await stepOnce(sql, chain, safe, log)).toMatchObject({ handled: false });
    });

    it("ends an old failed-search episode on reconciliation so manual resubmission starts fresh", async () => {
      await confirmedWithFailedSearch();
      await failingFor(config.chainSearchGiveUpMs + 1);
      chain.observation = { kind: "unknown" };
      expect(await stepOnce(sql, chain, retrying, log)).toMatchObject({ to: "reconciliation_required" });
      expect(await scheduleOf()).toMatchObject({ chain_search_failed_since: null, retry_after: null });
      // The API's manual resubmit starts the next worker episode; its historical-row reset is
      // independently checked through the real HTTP route in the API suite.
      await sql`UPDATE chain.transactions SET state = 'created', attempts = 0, tx_hash = NULL,
        submitted_at = NULL WHERE id = ${transactionId}`;
      expect(await stepOnce(sql, chain, retrying, log)).toMatchObject({
        to: "created", reason: "reconciliation_check_failed", waiting: true,
      });
      expect((await scheduleOf()).chain_search_failed_since!.getTime()).toBeGreaterThan(Date.now() - 10_000);
    });

    it.each(["matching receipt", "successful lookup"])("starts a fresh search failure episode after %s recovery and a finality outage", async (recovery) => {
      await confirmedWithFailedSearch();
      await failingFor(config.chainSearchGiveUpMs + 1);
      chain.observation = recovery === "matching receipt" ? receipt(101, BLOCK_B) : receipt(101, BLOCK_B, "reverted");
      chain.anchoredError = null;
      chain.anchored = null;
      chain.finalized = null;
      const safe = { ...retrying, finalityTag: "safe" as const };
      expect(await stepOnce(sql, chain, safe, log)).toMatchObject({ reason: "finality_read_failed" });
      const schedule = await scheduleOf();
      expect(schedule.chain_search_failed_since).toBeNull();
      expect(schedule.retry_after).toBeInstanceOf(Date);
      expect(await stepOnce(sql, chain, safe, log)).toMatchObject({ handled: false });

      // The finality retry is eligible outside the watch, but the next search outage must
      // start a new search clock rather than inherit the already recovered failure run.
      await sql`UPDATE chain.transactions SET retry_after = now() WHERE id = ${transactionId}`;
      chain.observation = receipt(101, BLOCK_B, "reverted");
      chain.anchoredError = new Error("new search outage");
      expect(await stepOnce(sql, chain, safe, log)).toMatchObject({
        to: "confirmed", reason: "duplicate_check_failed", waiting: true,
      });
      expect((await scheduleOf()).chain_search_failed_since!.getTime()).toBeGreaterThan(Date.now() - 10_000);
    });

    it("retains the recheck interval for a failed confirmed search beyond the watch", async () => {
      await confirmedWithFailedSearch();
      await sql`UPDATE chain.transactions SET updated_at = now() WHERE id = ${transactionId}`;
      const delayed = { ...retrying, recheckIntervalMs: 60_000 };
      expect(await stepOnce(sql, chain, delayed, log)).toMatchObject({ handled: false });
      await sql`UPDATE chain.transactions SET updated_at = now() - interval '2 minutes' WHERE id = ${transactionId}`;
      expect(await stepOnce(sql, chain, delayed, log)).toMatchObject({ transactionId, reason: "anchored_elsewhere_check_failed" });
    });

    it("clears a recovered confirmed search after its reorg watch and follows the anchor", async () => {
      await confirmedWithFailedSearch();
      chain.anchoredError = null;
      chain.anchored = { root: ROOT, txHash: TX_HASH_2 };
      const result = await stepOnce(sql, chain, retrying, log);
      expect(result).toMatchObject({ transactionId, to: "submitted", reason: "anchored_by_another_transaction" });
      expect(await scheduleOf()).toMatchObject({ chain_search_failed_since: null, retry_after: null });
    });

    it("starts the bound again once a search answers", async () => {
      chain.anchoredError = new Error("429 Too Many Requests");
      await step();
      await failingFor(config.chainSearchGiveUpMs - 1_000);
      chain.anchoredError = null;
      expect(await step()).toMatchObject({ to: "submitted" });
      expect(await scheduleOf()).toMatchObject({ chain_search_failed_since: null, retry_after: null });
    });

    it("steps aside for its retry delay, so a later row on the chain is still sent", async () => {
      // A second batch, created after the failing one: oldest-first, it would sit behind it.
      const laterBatchRow = randomUUID();
      const laterBatchId = `0x${laterBatchRow.replace(/-/g, "").repeat(2)}`;
      const laterTransaction = randomUUID();
      await sql`
        INSERT INTO chain.anchor_batches (
          id, batch_id, merkle_root, manifest_hash,
          manifest_object_key, schema_version, record_count
        ) VALUES (
          ${laterBatchRow}, ${laterBatchId}, ${ROOT}, ${MANIFEST},
          'manifests/later.json', '1', 2
        )
      `;
      await sql`
        INSERT INTO chain.transactions (id, batch_id, intent_key, chain_id, state, created_at)
        VALUES (
          ${laterTransaction}, ${laterBatchRow},
          ${`anchor:${laterBatchId}`}, ${CHAIN_ID}, 'created', now() + interval '1 second'
        )
      `;

      chain.anchoredError = new Error("429 Too Many Requests");
      const failed = await stepOnce(sql, chain, retrying, log);
      expect(failed).toMatchObject({ transactionId, reason: "reconciliation_check_failed" });
      expect((await scheduleOf()).retry_after!.getTime()).toBeGreaterThan(Date.now() + 30_000);

      // The endpoint answers again; the next pass takes the later row, not the waiting one.
      chain.anchoredError = null;
      chain.hashes = [TX_HASH_2];
      const next = await stepOnce(sql, chain, retrying, log);
      expect(next).toMatchObject({ transactionId: laterTransaction, to: "submitted" });
      expect((await stateOf()).state).toBe("created");
      expect(await stepOnce(sql, chain, retrying, log)).not.toMatchObject({ transactionId });

      // Once its delay is over it is searched again.
      await sql`UPDATE chain.transactions SET retry_after = now() WHERE id = ${transactionId}`;
      expect(await stepOnce(sql, chain, retrying, log)).toMatchObject({ transactionId, to: "submitted" });
    });
  });

  describe("finality tag", () => {
    const safeHead = { ...config, finalityTag: "safe" as const };

    it("stays included past the depth until the block is at or below the safe head", async () => {
      await stepOnce(sql, chain, safeHead, log);
      chain.observation = receipt(100, BLOCK_A);
      chain.head = 110;
      chain.finalized = 99;
      const waiting = await stepOnce(sql, chain, safeHead, log);

      expect(waiting).toMatchObject({ to: "included", reason: "awaiting_finality" });
      expect(chain.finalizedTags).toContain("safe");
      expect((await stateOf()).confirmed_at).toBeNull();

      chain.finalized = 100;
      await stepOnce(sql, chain, safeHead, log);
      expect((await stateOf()).state).toBe("confirmed");
    });

    it("waits with a recorded reason when the tag cannot be read, instead of using depth alone", async () => {
      await stepOnce(sql, chain, safeHead, log);
      chain.observation = receipt(100, BLOCK_A);
      chain.head = 110;
      chain.finalized = null;
      const result = await stepOnce(sql, chain, safeHead, log);

      expect(result).toMatchObject({ reason: "finality_read_failed", waiting: true });
      const row = await stateOf();
      expect(row.state).toBe("submitted");
      expect(row.last_error).toMatch(/^finality_read_failed: /);
    });

    it("does not read a tag when it is none", async () => {
      await step();
      chain.observation = receipt(100, BLOCK_A);
      chain.head = 102;
      await step();

      expect((await stateOf()).state).toBe("confirmed");
      expect(chain.finalizedTags).toEqual([]);
    });

    it("reads a nonce for settling no higher than the finalized head", async () => {
      // A nonce taken at a block a reorg can undo can be freed again, and the send then mined.
      await stepOnce(sql, chain, safeHead, log);
      chain.observation = { kind: "unknown" };
      chain.head = 100;
      chain.finalized = 50;
      await stepOnce(sql, chain, safeHead, log);

      expect(chain.confirmedNonceAt).toEqual([50]);
    });
  });
});
