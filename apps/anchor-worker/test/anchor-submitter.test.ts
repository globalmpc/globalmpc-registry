import { CreTriggerError } from "../src/cre-trigger.js";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import postgres from "postgres";
import { runMigrations } from "@mpc/db";
import {
  chainBacklog,
  extendReorgWatch,
  otherChainsInFlight,
  shouldBackOff,
  stepCreOnce,
  type ChainClient,
  type SubmitterConfig,
} from "../src/anchor-submitter.js";
import { InvalidChainHeader, type Observation } from "../src/anchor-state.js";

const describeDb = process.env["DATABASE_URL"] ? describe : describe.skip;
const CHAIN_ID = 97;
const ROOT = `0x${"11".repeat(32)}`;
const MANIFEST = `0x${"22".repeat(32)}`;
const TX_HASH = `0x${"44".repeat(32)}`;
const BLOCK_A = `0x${"aa".repeat(32)}`;
const BLOCK_C = `0x${"cc".repeat(32)}`;
const BLOCK_B = `0x${"bb".repeat(32)}`;

const config: SubmitterConfig = {
  chainId: CHAIN_ID,
  contractAddress: `0x${"cc".repeat(20)}`,
  confirmationDepth: 3,
  maxAttempts: 3,
  dropTimeoutMs: 60_000,
  // Tests must re-check immediately. With an interval, stage transitions go unobserved.
  reorgWatchMs: 60 * 60 * 1000,
  recheckIntervalMs: 0,
  finalityTag: "finalized",
  // Retried at once unless a case tests the delay; given up only by cases that test it.
  chainSearchRetryMs: 0,
  chainSearchGiveUpMs: 60 * 60 * 1000,
};
const GAS_USED = 100_000n;
const GAS_PRICE = 1_000_000_000n;
let caseBatchId = "";

const receipt = (
  blockNumber: number,
  blockHash: string,
  status: "success" | "reverted" = "success",
  extra: {
    missingGas?: boolean;
    l1Fee?: bigint;
    rootSubmissions?: { batchId: string; root: string; contract?: string; manifestHash?: string; recordCount?: number; schemaVersion?: string }[];
    /** The contract that emitted the default RootSubmitted. Default: the configured one. */
    contract?: string;
  } = {},
): Observation => ({
  kind: "receipt",
  status,
  blockNumber,
  blockHash,
  gasUsed: GAS_USED,
  effectiveGasPrice: extra.missingGas ? null : GAS_PRICE,
  l1Fee: extra.l1Fee ?? 0n,
  // A successful report emits RootSubmitted.
  rootSubmissions: (
    extra.rootSubmissions ?? (status === "success" ? [{ batchId: caseBatchId, root: ROOT }] : [])
  ).map((log) => ({ contract: extra.contract ?? config.contractAddress, manifestHash: MANIFEST, recordCount: 2, schemaVersion: "1", ...log })),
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
  observation: Awaited<ReturnType<ChainClient["observe"]>> = { kind: "pending" };
  /** What `getBatch` and the RootSubmitted log say about the batch. null = not on chain. */
  anchored: { root: string; txHash: string | null } | null = null;
  withoutCode = new Set<string>();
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

  reads: string[] = [];
  canonical: string | Error | undefined;
  originalBlock = BLOCK_C;
  async canonicalBlockHash(height: number): Promise<string> {
    this.reads.push("canonical");
    if (this.canonical instanceof Error) throw this.canonical;
    if (this.observation.kind === "removed" || this.observation.kind === "disputed") return this.canonical ?? BLOCK_A;
    if (this.observation.kind !== "receipt") {
      if (height !== 100) throw new Error("wrong recorded height");
      return this.canonical ?? this.originalBlock;
    }
    if (this.observation.blockNumber !== height) {
      if (height !== 100) throw new Error("wrong height");
      return this.originalBlock;
    }
    return this.canonical ?? this.observation.blockHash;
  }

  headUnavailable = false;
  async headBlockNumber(): Promise<number> {
    if (this.headUnavailable) throw new Error("head unavailable");
    this.reads.push("head");
    return this.head;
  }

  /** What the node reports for the finality tag. null: the read fails. */
  finalized: number | null | undefined;
  finalizedTags: string[] = [];

  partial: InvalidChainHeader["partial"];
  malformed = false;
  finalizedHash: string | undefined;
  finalizedParent: string | undefined;
  async finalizedBlock(tag: string) {
    this.reads.push("finalized");
    this.finalizedTags.push(tag);
    if (this.partial) throw new InvalidChainHeader("incomplete", this.partial);
    if (this.malformed) throw new InvalidChainHeader("malformed");
    if (this.finalized === null) throw new Error("tag not supported");
    const finalized = this.finalized ?? this.head;
    const hashAt = (height: number) => height === 100 ? BLOCK_A : height === 101 ? BLOCK_C : height === 140 ? BLOCK_B : `0x${height.toString(16).padStart(64, "0")}`;
    return {
      number: finalized, hash: this.finalizedHash ?? hashAt(finalized),
      parentHash: this.finalizedParent ?? hashAt(finalized - 1),
    };
  }
  observeError: Error | null = null;
  async observe(): ReturnType<ChainClient["observe"]> {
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
    // Drain reports intentionally range over every project/chain. Other API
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
    await sql`DELETE FROM chain.reorg_events`;
    await sql`DELETE FROM chain.gas_spend`;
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

  it.each([56, 97])("stops superseded sends but still watches prior hashes after replacement on %i", async target => {
    const replacement = "ffffffff-ffff-ffff-ffff-ffffffffffff";
    await sql`INSERT INTO chain.transactions (id, batch_id, intent_key, chain_id, state, created_at)
      SELECT ${replacement}, batch_id, ${randomUUID()}, ${target}, 'failed', created_at
      FROM chain.transactions WHERE id = ${transactionId}`;
    try {
      expect(await step()).toMatchObject({ handled: false });
      expect(await chainBacklog(sql, CHAIN_ID)).toMatchObject({ pending: 0 });
      expect(await otherChainsInFlight(sql, 56, config.reorgWatchMs)).toEqual([]);
      await sql`UPDATE chain.transactions SET state = 'submitted', tx_hash = ${TX_HASH}, submitted_at = now()
        WHERE id = ${transactionId}`;
      expect(await otherChainsInFlight(sql, 56, config.reorgWatchMs)).toEqual([{ chainId: 97, inFlight: 1 }]);
      chain.head = 130;
      chain.observation = receipt(100, BLOCK_A);
      expect(await step()).toMatchObject({ transactionId, to: "confirmed" });
      chain.observation = { kind: "removed" };
      chain.canonical = BLOCK_B;
      await step();
      expect(await sql`SELECT id FROM chain.reorg_events WHERE transaction_id = ${transactionId}`).toHaveLength(1);
      expect(await sql`SELECT event_type FROM core.outbox WHERE aggregate_id = ${batchRowId}`).toHaveLength(0);
    } finally {
      await sql`DELETE FROM chain.transactions WHERE id = ${replacement}`;
    }
  });

  it("clears only superseded failures from worker and API alerts", async () => {
    await sql`UPDATE chain.transactions SET state = 'failed' WHERE id = ${transactionId}`;
    const failures = () => sql.begin(async tx => {
      await tx`SET LOCAL ROLE mpc_app`;
      return tx`SELECT value::int FROM core.operational_gauges() WHERE metric = 'anchor_transactions' AND label = 'failed'`;
    });
    expect(await failures()).toEqual([{ value: 1 }]);
    expect(await chainBacklog(sql, CHAIN_ID)).toMatchObject({ needsAttention: 1 });
    await sql`INSERT INTO chain.transactions (id, batch_id, intent_key, chain_id, state, created_at, tx_hash, block_number, block_hash)
      SELECT 'ffffffff-ffff-ffff-ffff-ffffffffffff', batch_id, ${randomUUID()}, chain_id, 'confirmed', created_at,
        ${TX_HASH}, 100, ${BLOCK_A} FROM chain.transactions WHERE id = ${transactionId}`;
    expect(await failures()).toEqual([]);
    expect(await chainBacklog(sql, CHAIN_ID)).toMatchObject({ needsAttention: 0, confirmed: 1 });
  });

  it.each(["timeout", "http_status:429"] as const)("reserves the correct window after %s", async reason => {
    let sends = 0;
    const prepare = async () => ({
      workflowId: "test", workflowEpoch: "1", issueLookupToken: () => "r".repeat(43),
      send: async () => { sends++; throw new CreTriggerError(reason); },
    });
    await stepCreOnce(sql, chain, config, log, prepare);
    const [row] = await sql`SELECT cre_lookup_hash IS NOT NULL AS reserved,
      cre_next_attempt_at > now() + interval '69 minutes' AS long_wait
      FROM chain.transactions WHERE id = ${transactionId}`;
    expect(row).toEqual({ reserved: reason === "timeout", long_wait: reason === "timeout" });
    await stepCreOnce(sql, chain, config, log, prepare);
    expect(sends).toBe(1);
    expect(await step()).toMatchObject({ to: "submitted" });
  });

  it.each([1, 3])("notifies only exhausted gateway rejections after RPC give-up (limit %i)", async maxAttempts => {
    const rejection = "cre_gateway_rejected:http_status:403";
    await sql`UPDATE chain.transactions SET attempts = 1, last_error = ${rejection},
      chain_search_failed_since = now() - interval '2 hours', updated_at = now() - interval '2 hours'
      WHERE id = ${transactionId}`;
    chain.anchoredError = new Error("RPC unavailable");
    await stepCreOnce(sql, chain, { ...config, maxAttempts }, log, async () => undefined);
    const prefix = maxAttempts === 1 ? rejection + ": " : "";
    expect(await stateOf()).toMatchObject({ state: "reconciliation_required",
      last_error: expect.stringContaining(prefix + "chain_search_unavailable: Error: RPC unavailable") });
    expect(await sql`SELECT id FROM core.outbox WHERE aggregate_id = ${batchRowId} AND event_type = 'anchor.failed'`)
      .toHaveLength(maxAttempts === 1 ? 1 : 0);
  });

  it("keeps the final gateway rejection through a transient reconciliation failure", async () => {
    const prepare = async () => ({
      workflowId: "test", workflowEpoch: "1", issueLookupToken: () => "r".repeat(43),
      send: async () => { throw new CreTriggerError("http_status:403"); },
    });
    const run = () => stepCreOnce(sql, chain, { ...config, maxAttempts: 1, dropTimeoutMs: 0 }, log, prepare);
    await run();
    chain.anchoredError = new Error("temporarily unavailable");
    await run();
    chain.anchoredError = null;
    expect(await run()).toMatchObject({ to: "reconciliation_required", reason: "cre_gateway_rejected" });
    expect(await stateOf()).toMatchObject({ last_error: "cre_gateway_rejected:http_status:403" });
    expect(await sql`SELECT event_type FROM core.outbox WHERE aggregate_id = ${batchRowId}`)
      .toEqual([{ event_type: "anchor.failed" }]);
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

  it("remembers the observed Receiver if event search fails after getBatch", async () => {
    const partial = Object.assign(chain, {
      anchoredBatch: async (_id: string, _address: string, observed?: () => void) => {
        observed?.();
        throw new Error("log timeout");
      },
    });
    await stepCreOnce(sql, partial, config, log, async () => ({
      workflowId: "test", workflowEpoch: "1", issueLookupToken: () => "unused", send: async () => TX_HASH,
    }));
    const [row] = await sql`SELECT contract_address, attempts, state FROM chain.transactions WHERE id = ${transactionId}`;
    expect(row).toEqual({ contract_address: config.contractAddress, attempts: 0, state: "created" });
    await sql`UPDATE chain.transactions SET retry_after = now(), updated_at = now() - interval '1 hour',
      chain_search_failed_since = now() - interval '2 hours' WHERE id = ${transactionId}`;
    expect(await stepCreOnce(sql, partial, config, log, async () => undefined))
      .toMatchObject({ to: "reconciliation_required", reason: "chain_search_unavailable" });
    expect(await stateOf()).toMatchObject({ attempts: 0 });
  });

  it.each([{}, { root: BLOCK_A }, { recordCount: 3 }])("pins unresolved evidence through a later Receiver rotation (%j)", async change => {
    const commitment = { root: ROOT, manifestHash: MANIFEST, recordCount: 2, txHash: null, ...change };
    chain.anchored = commitment;
    const prepare = async () => ({
      workflowId: "test", workflowEpoch: "1",
      issueLookupToken: () => { throw new Error("already anchored"); },
      send: async () => { throw new Error("already anchored"); },
    });
    expect(await stepCreOnce(sql, chain, config, log, prepare)).toMatchObject({ to: "reconciliation_required" });
    await sql`UPDATE chain.transactions SET state = 'created', cre_retry_requested = contract_address IS NOT NULL
      WHERE id = ${transactionId}`;
    const rotated = { ...config, contractAddress: "0x" + "bb".repeat(20) };
    expect(await stepCreOnce(sql, chain, rotated, log, prepare)).toMatchObject({ to: "reconciliation_required" });
    expect(chain.anchoredAsked).toEqual([config.contractAddress, config.contractAddress]);
    expect(await stateOf()).toMatchObject({ attempts: 0 });
  });

  it("clears a recovered old Receiver lookup while the reservation still prevents cutover", async () => {
    await sql`UPDATE chain.transactions SET contract_address = ${"0x" + "bb".repeat(20)},
      cre_retry_requested = true, cre_next_attempt_at = now() + interval '1 hour',
      chain_search_failed_since = now() - interval '2 hours' WHERE id = ${transactionId}`;
    expect(await stepCreOnce(sql, chain, config, log, async () => undefined)).toMatchObject({ waiting: true });
    const [row] = await sql`SELECT state, chain_search_failed_since, attempts FROM chain.transactions WHERE id = ${transactionId}`;
    expect(row).toEqual({ state: "created", chain_search_failed_since: null, attempts: 0 });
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
        block_number: string | null;
        reorg_watch_until: Date | null;
        confirmations: number;
        attempts: number;
        last_error: string | null;
        confirmed_at: Date | null;
      }[]
    >`
      SELECT state, tx_hash, block_hash, block_number, reorg_watch_until, confirmations, attempts, last_error, confirmed_at
      FROM chain.transactions WHERE id = ${transactionId}
    `;
    return row!;
  }

  // Adopt the hash from a verified Receiver commitment. No private key or direct send.
  async function step(db = sql) {
    const commitment = { root: ROOT, txHash: TX_HASH, manifestHash: MANIFEST, recordCount: 2, schemaVersion: "1" };
    chain.anchored = commitment;
    const result = await stepCreOnce(db, chain, config, log, async () => ({
      workflowId: "test", workflowEpoch: "1",
      issueLookupToken: () => { throw new Error("already anchored"); },
      send: async () => { throw new Error("already anchored"); },
    }));
    chain.anchored = null;
    return result;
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
      await expect(step(worker)).resolves.toMatchObject({
        transactionId, from: "created", to: "submitted",
      });
      expect(await stateOf()).toMatchObject({ state: "submitted", tx_hash: TX_HASH });
      chain.observation = receipt(100, BLOCK_A);
      chain.head = 102;
      await step(worker);
      expect(await stateOf()).toMatchObject({ state: "confirmed", tx_hash: TX_HASH });
      expect(await sql`
        SELECT event_type FROM core.outbox WHERE aggregate_id = ${batchRowId}
      `).toEqual([{ event_type: "anchor.confirmed" }]);
    } finally {
      await worker.end();
      await sql`DROP ROLE ${sql(login)}`;
    }
  });

  it.each([["success", BLOCK_B], ["reverted", BLOCK_A], ["reverted", BLOCK_B]] as const)(
    "withdraws confirmation on contradictory %s receipt at %s without gas", async (status, hash) => {
      await step();
      chain.observation = receipt(100, BLOCK_A);
      chain.head = 130;
      expect(await step()).toMatchObject({ to: "confirmed" });
      chain.observation = receipt(100, hash, status, { missingGas: true });
      expect(await step()).toMatchObject({ to: "reconciliation_required" });
      expect(await stateOf()).toMatchObject({ confirmed_at: null, block_hash: null });
    },
  );

  it("retries incomplete accounting without writing invalid gas or confirming prematurely", async () => {
    await step();
    chain.head = 130;
    chain.observation = receipt(100, BLOCK_A, "success", { missingGas: true });
    expect(await step()).toMatchObject({ to: "submitted", waiting: true });
    const [row] = await sql`SELECT gas_used, retry_after FROM chain.transactions WHERE id = ${transactionId}`;
    expect(row?.gas_used).toBeNull();
    expect(row?.retry_after).toBeTruthy();
    chain.observation = receipt(100, BLOCK_A);
    expect(await step()).toMatchObject({ to: "confirmed" });
  });

  it("retries disputed evidence before inclusion and withdraws a contradicted proof immediately", async () => {
    await step();
    chain.observation = { kind: "disputed" };
    expect(await step()).toMatchObject({ to: "submitted", waiting: true });
    chain.head = 130;
    chain.observation = receipt(100, BLOCK_A);
    expect(await step()).toMatchObject({ to: "confirmed" });
    chain.observation = { kind: "disputed" };
    expect(await step()).toMatchObject({ to: "reconciliation_required" });
    expect(await stateOf()).toMatchObject({ confirmed_at: null, block_hash: null });
  });

  it.each(["finalizedHash", "finalizedParent"] as const)("rejects a repeated distant %s", async field => {
    await step();
    chain.observation = receipt(100, BLOCK_A);
    chain.head = 130;
    chain.finalized = 120;
    chain[field] = BLOCK_A;
    expect(await step()).toMatchObject({ to: "submitted", waiting: true });
    chain[field] = undefined;
    expect(await step()).toMatchObject({ to: "confirmed" });
    chain[field] = BLOCK_A;
    expect(await step()).toMatchObject({ to: "reconciliation_required" });
  });

  it.each([100, 101])("rejects conflicting finality at height %i before and after confirmation", async height => {
    await step();
    chain.observation = receipt(100, BLOCK_A);
    chain.head = 130;
    chain.finalized = height;
    const field = height === 100 ? "finalizedHash" : "finalizedParent";
    chain[field] = BLOCK_B;
    expect(await step()).toMatchObject({ to: "submitted", waiting: true });
    chain[field] = BLOCK_A;
    expect(await step()).toMatchObject({ to: "confirmed" });
    chain[field] = BLOCK_B;
    expect(await step()).toMatchObject({ to: "reconciliation_required" });
    expect(await stateOf()).toMatchObject({ confirmed_at: null, block_hash: null });
  });

  it.each([BLOCK_A, BLOCK_B, new Error("unavailable")])("checks the recorded block after removed logs (%s)", async hash => {
    await step();
    chain.observation = receipt(100, BLOCK_A);
    chain.head = 130;
    await step();
    chain.reads = [];
    chain.observation = { kind: "removed" };
    chain.canonical = hash;
    expect(await step()).toMatchObject({ to: "reconciliation_required" });
    expect(chain.reads).toEqual(["canonical"]);
    expect(await stateOf()).toMatchObject({ confirmed_at: null, block_number: null });
    const events = await sql`SELECT previous_block_hash FROM chain.reorg_events WHERE transaction_id = ${transactionId}`;
    expect(events).toEqual(hash === BLOCK_B ? [{ previous_block_hash: BLOCK_A }] : []);
  });

  it.each([
    { finalityConflict: true, original: BLOCK_C, events: 0 },
    { finalityConflict: true, original: BLOCK_A, events: 0 },
    { finalityConflict: false, original: BLOCK_A, events: 0 },
    { finalityConflict: false, original: BLOCK_C, events: 0 },
    { finalityConflict: false, original: BLOCK_C, canonical: BLOCK_C, events: 0 },
    { finalityConflict: false, original: BLOCK_C, canonical: `0x${"dd".repeat(32)}`, events: 1 },
  ])("records only proven displacement on a disputed replacement %j", async ({ finalityConflict, original, canonical, events }) => {
    await step();
    chain.observation = receipt(100, BLOCK_A);
    chain.head = 130;
    await step();
    chain.originalBlock = original;
    chain.observation = receipt(101, BLOCK_B);
    if (finalityConflict) chain.finalized = 101;
    else chain.canonical = canonical ?? BLOCK_A;
    expect(await step()).toMatchObject({ to: "reconciliation_required" });
    expect(await stateOf()).toMatchObject({ confirmed_at: null, block_hash: null });
    const history = await sql`SELECT previous_block_hash FROM chain.reorg_events WHERE transaction_id = ${transactionId}`;
    expect(history).toHaveLength(events);
    if (events) expect(history[0]!.previous_block_hash).toBe(BLOCK_A);
  });

  it.each([
    { number: 99, hash: BLOCK_C, parentHash: null, next: "included" },
    { number: 120, hash: BLOCK_A, parentHash: null, next: "reconciliation_required" },
    { number: 120, hash: null, parentHash: BLOCK_A, next: "reconciliation_required" },
    { number: 100, hash: BLOCK_B, parentHash: null, next: "reconciliation_required" },
    { number: 101, hash: null, parentHash: BLOCK_B, next: "reconciliation_required" },
  ])("uses partial finality only to withdraw confirmation (%j)", async ({ next, ...header }) => {
    await step();
    chain.observation = receipt(100, BLOCK_A);
    chain.head = 130;
    await step();
    chain.partial = header;
    expect(await step()).toMatchObject({ to: next });
    expect(await stateOf()).toMatchObject({ confirmed_at: null });
    if (next === "included") {
      chain.partial = { number: 100, hash: BLOCK_A, parentHash: null };
      expect(await step()).toMatchObject({ to: "included" });
    }
  });

  it("retries a finalized tag above the sampled head before granting confirmation", async () => {
    await step();
    chain.head = 130;
    chain.observation = receipt(100, BLOCK_A);
    chain.finalized = 131;
    expect(await step()).toMatchObject({ to: "submitted", reason: "finality_read_failed" });
    chain.finalized = 130;
    expect(await step()).toMatchObject({ to: "confirmed" });
  });

  it("keeps canonical gas evidence during a finality outage without granting confirmation", async () => {
    await step();
    chain.head = 130;
    chain.observation = receipt(100, BLOCK_A);
    chain.finalized = null;
    expect(await step()).toMatchObject({ to: "submitted", waiting: true });
    const ledger = () => sql`SELECT tx_hash FROM chain.gas_spend WHERE transaction_id = ${transactionId}`;
    expect(await ledger()).toEqual([{ tx_hash: TX_HASH }]);
    chain.finalized = 120;
    expect(await step()).toMatchObject({ to: "confirmed" });
    expect(await ledger()).toHaveLength(1);
  });

  it("reports outstanding inclusion age until finality catches up", async () => {
    await step();
    chain.observation = receipt(100, BLOCK_A);
    chain.head = 130;
    chain.finalized = 99;
    await sql`UPDATE chain.transactions SET submitted_at = now() - interval '2 hours' WHERE id = ${transactionId}`;
    expect(await step()).toMatchObject({ to: "included" });
    const ages = () => sql`SELECT value::int FROM core.operational_gauges() WHERE metric = 'anchor_oldest_included_seconds'`;
    expect((await ages())[0]?.value).toBeGreaterThanOrEqual(7200);
    chain.finalized = 130;
    expect(await step()).toMatchObject({ to: "confirmed" });
    expect(await ages()).toHaveLength(0);
  });

  it("bounds malformed finality evidence even when the head is unavailable", async () => {
    await step();
    chain.observation = receipt(100, BLOCK_A);
    chain.head = 130;
    await step();
    chain.malformed = true;
    chain.headUnavailable = true;
    expect(await step()).toMatchObject({ reason: "invalid_chain_header", waiting: true });
    await sql`UPDATE chain.transactions SET chain_search_failed_since = now() - interval '2 hours'
      WHERE id = ${transactionId}`;
    expect(await step()).toMatchObject({ to: "reconciliation_required" });
  });

  it.each(["finalizedHash", "finalizedParent"] as const)("disputes a displaced hash reused by a distant %s", async field => {
    await step();
    chain.head = 130;
    chain.observation = receipt(100, BLOCK_A);
    expect(await step()).toMatchObject({ to: "confirmed" });
    chain.observation = receipt(101, BLOCK_B);
    chain.finalized = 120;
    chain[field] = BLOCK_A;
    expect(await step()).toMatchObject({ to: "reconciliation_required", reason: "inconsistent_original_block" });
  });

  it.each([100, 101])("disputes conflicting finality over the original height at %i", async finalized => {
    await step();
    chain.head = 130;
    chain.observation = receipt(100, BLOCK_A);
    expect(await step()).toMatchObject({ to: "confirmed" });
    chain.observation = receipt(90, BLOCK_B);
    chain.originalBlock = BLOCK_C;
    chain.finalized = finalized;
    chain.finalizedHash = BLOCK_A;
    expect(await step()).toMatchObject({ to: "reconciliation_required", reason: "inconsistent_original_block" });
    expect(await stateOf()).toMatchObject({ confirmed_at: null, block_number: null });
  });

  it("withholds reorg evidence when the finalized tag conflicts with its canonical lookup", async () => {
    await step();
    chain.head = 130;
    chain.observation = receipt(100, BLOCK_A);
    await step();
    chain.canonical = BLOCK_B;
    chain.finalizedBlock = async () => ({ number: 120, hash: BLOCK_C, parentHash: BLOCK_B, conflict: true });
    expect(await step()).toMatchObject({ to: "reconciliation_required" });
    expect(await sql`SELECT id FROM chain.reorg_events WHERE transaction_id = ${transactionId}`).toHaveLength(0);
  });

  it("does not infer displacement from a mined observation reusing the recorded hash at another height", async () => {
    await step();
    chain.head = 130;
    chain.observation = receipt(100, BLOCK_A);
    await step();
    chain.observation = { kind: "mined", blockNumber: 101, blockHash: BLOCK_A };
    expect(await step()).toMatchObject({ to: "reconciliation_required" });
    expect(await sql`SELECT id FROM chain.reorg_events WHERE transaction_id = ${transactionId}`).toHaveLength(0);
  });

  it.each(["receipt", "mined"])("rejects one canonical hash at different heights for %s", async kind => {
    await step();
    chain.head = 130;
    chain.observation = receipt(100, BLOCK_A);
    await step();
    chain.originalBlock = BLOCK_B;
    chain.observation = kind === "receipt" ? receipt(101, BLOCK_B) : { kind: "mined", blockNumber: 101, blockHash: BLOCK_B };
    expect(await step()).toMatchObject({ to: "reconciliation_required" });
    expect(await sql`SELECT id FROM chain.reorg_events WHERE transaction_id = ${transactionId}`).toHaveLength(0);
  });

  it("finishes a watch after an outage without a failed receipt lookup", async () => {
    await step();
    chain.head = 130;
    chain.observation = receipt(100, BLOCK_A);
    expect(await step()).toMatchObject({ to: "confirmed" });
    await sql`UPDATE chain.transactions SET confirmed_at = now() - interval '4 hours',
      reorg_watch_until = now() - interval '3 hours' WHERE id = ${transactionId}`;
    expect(await step()).toMatchObject({ to: "confirmed" });
    expect((await step()).handled).toBe(false);
  });

  it("withholds a re-mined receipt if the original block is still canonical", async () => {
    await step();
    chain.observation = receipt(100, BLOCK_A);
    chain.head = 130;
    await step();
    chain.observation = receipt(101, BLOCK_B);
    chain.originalBlock = BLOCK_A;
    expect(await step()).toMatchObject({ to: "reconciliation_required", reason: "unverified_receipt_move" });
    expect(await sql`SELECT id FROM chain.reorg_events WHERE transaction_id = ${transactionId}`).toHaveLength(0);
  });

  it("refreshes confirmation counts without extending the watch", async () => {
    await step();
    chain.observation = receipt(100, BLOCK_A);
    chain.head = 100;
    await step();
    chain.head = 101;
    await step();
    expect((await stateOf()).confirmations).toBe(2);
    chain.head = 102;
    await step();
    const first = await stateOf();
    chain.head = 106;
    await step();
    expect(await stateOf()).toMatchObject({
      confirmations: 7, confirmed_at: first.confirmed_at, reorg_watch_until: first.reorg_watch_until,
    });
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
  it("requires a matching Receiver event before confirming a successful receipt", async () => {
    await step();
    chain.observation = receipt(100, BLOCK_A, "success", { rootSubmissions: [] });
    chain.head = 130;
    await step();
    expect(await stateOf()).toMatchObject({ state: "reconciliation_required", last_error: "receipt_without_root_submitted" });
  });

  it.each([
    { changed: { root: BLOCK_B }, expected: "reconciliation_required" },
    { changed: { schemaVersion: "2" }, expected: "reconciliation_required" },
    { changed: { root: BLOCK_B, batchId: BLOCK_C }, expected: "confirmed" },
    { changed: { root: BLOCK_B, contract: "0x" + "bb".repeat(20) }, expected: "confirmed" },
    { changed: {}, expected: "confirmed" },
  ])("scopes conflicting receipt events to this batch and Receiver ($changed)", async ({ changed, expected }) => {
    await step();
    const event = { batchId: caseBatchId, root: ROOT };
    chain.observation = receipt(100, BLOCK_A, "success", { rootSubmissions: [event, { ...event, ...changed }] });
    chain.head = 130;
    expect(await step()).toMatchObject({ to: expected });
  });

  it.each([{ manifestHash: BLOCK_B }, { recordCount: 3 }, { schemaVersion: "2" }])(
    "rejects a receipt with a matching root but different commitment %j", async (changed) => {
      await step();
      chain.observation = receipt(100, BLOCK_A, "success", {
        rootSubmissions: [{ batchId: caseBatchId, root: ROOT, ...changed }],
      });
      chain.head = 130;
      await step();
      expect(await stateOf()).toMatchObject({ state: "reconciliation_required", confirmed_at: null });
    },
  );

  it.each([BLOCK_B, new Error("RPC unavailable")])("retries unverified receipt blocks before confirming (%s)", async conflict => {
    await step();
    chain.head = 130;
    chain.observation = receipt(100, BLOCK_A);
    chain.canonical = conflict;
    await step();
    expect(await stateOf()).toMatchObject({ state: "submitted", confirmed_at: null, block_number: null });
    chain.canonical = BLOCK_A;
    expect(await step()).toMatchObject({ to: "confirmed" });
  });

  it.each([
    { head: null, finalized: 99, expected: "included" },
    { head: 101, finalized: null, expected: "included" },
    { head: null, finalized: 100, expected: "confirmed" },
    { head: 102, finalized: null, expected: "confirmed" },
    { head: null, finalized: null, expected: "confirmed" },
  ])("uses partial evidence on recheck (head=$head, finalized=$finalized)", async ({ head, finalized, expected }) => {
    await step();
    chain.observation = receipt(100, BLOCK_A);
    chain.head = 130;
    expect(await step()).toMatchObject({ to: "confirmed" });
    chain.headUnavailable = head === null;
    chain.head = head ?? 0;
    chain.finalized = finalized;
    expect(await step()).toMatchObject({ to: expected, waiting: true });
    const row = await stateOf();
    expect(row.state).toBe(expected);
    expect(row.block_hash).toBe(BLOCK_A);
    if (expected === "included") {
      expect(row).toMatchObject({ confirmed_at: null, reorg_watch_until: null, confirmations: head === null ? 0 : 2 });
    }
    const [retry] = await sql`SELECT retry_after FROM chain.transactions WHERE id = ${transactionId}`;
    expect(retry!.retry_after).toBeInstanceOf(Date);
    chain.headUnavailable = false;
    chain.head = 130;
    chain.finalized = 100;
    expect(await step()).toMatchObject({ to: "confirmed" });
  });

  it("revokes confirmation on insufficient depth even if the canonical read fails", async () => {
    await step();
    chain.observation = receipt(100, BLOCK_A);
    chain.head = 130;
    await step();
    chain.head = 101;
    chain.canonical = new Error("block unavailable");
    expect(await step()).toMatchObject({ to: "included", waiting: true });
    expect(await stateOf()).toMatchObject({ confirmed_at: null, reorg_watch_until: null });
  });

  it.each(["success", "reverted"] as const)("handles %s without a matching event during finality outage", async status => {
    await step();
    chain.finalized = null;
    chain.observation = receipt(100, BLOCK_A, status, { rootSubmissions: [] });
    chain.anchoredError = new Error("search unavailable");
    expect(await step()).toMatchObject({ to: "submitted", waiting: true });
    chain.anchoredError = null;
    expect(await step()).toMatchObject({ to: status === "success" ? "reconciliation_required" : "reverted" });
    expect(chain.reads).toEqual(["canonical", "canonical"]);
  });

  it("checks canonicality after sampling both heights and rejects a fork switch during finality", async () => {
    await step();
    chain.head = 130;
    chain.observation = receipt(100, BLOCK_A);
    const readFinality = chain.finalizedBlock.bind(chain);
    chain.finalizedBlock = async tag => {
      const height = await readFinality(tag);
      chain.canonical = BLOCK_B;
      return height;
    };
    await step();
    expect(chain.reads).toEqual(["head", "finalized", "canonical"]);
    expect(await stateOf()).toMatchObject({ state: "submitted", confirmed_at: null });
  });

  it.each([true, false])("retries an inconsistent last observation past watch expiry (recover=%s)", async recover => {
    await step();
    chain.observation = receipt(100, BLOCK_A);
    chain.head = 130;
    await step();
    chain.observeError = new Error("inconsistent transaction receipt");
    expect(await step()).toMatchObject({ waiting: true });
    const [retry] = await sql`SELECT chain_search_failed_since, retry_after FROM chain.transactions WHERE id = ${transactionId}`;
    expect(retry).toMatchObject({ chain_search_failed_since: expect.any(Date), retry_after: expect.any(Date) });
    await sql`UPDATE chain.transactions SET confirmed_at = now() - interval '4 hours',
      reorg_watch_until = now() - interval '3 hours', chain_search_failed_since = now() - interval '2 hours'
      WHERE id = ${transactionId}`;
    if (recover) chain.observeError = null;
    expect(await step()).toMatchObject({ to: recover ? "confirmed" : "reconciliation_required" });
    const [row] = await sql`SELECT retry_after, chain_search_failed_since FROM chain.transactions WHERE id = ${transactionId}`;
    expect(row).toEqual({ retry_after: null, chain_search_failed_since: null });
    expect((await step()).handled).toBe(false);
  });

  it("withdraws confirmation and bounds retries when the head trails a mined receipt", async () => {
    await step();
    chain.observation = receipt(100, BLOCK_A);
    chain.head = 130;
    expect(await step()).toMatchObject({ to: "confirmed" });
    chain.head = 99;
    chain.finalized = 98;
    expect(await step()).toMatchObject({ to: "included", waiting: true });
    expect(await stateOf()).toMatchObject({ confirmed_at: null, confirmations: 0 });
    await sql`UPDATE chain.transactions SET chain_search_failed_since = now() - interval '2 hours'
      WHERE id = ${transactionId} AND chain_search_failed_since IS NOT NULL`;
    expect(await step()).toMatchObject({ to: "reconciliation_required" });
  });

  it("recovers a mined event after a late first receipt miss", async () => {
    await step();
    await sql`UPDATE chain.transactions SET submitted_at = now() - interval '2 hours' WHERE id = ${transactionId}`;
    chain.observation = { kind: "unknown" };
    expect(await step()).toMatchObject({ to: "submitted", waiting: true });
    chain.observation = receipt(100, BLOCK_A);
    chain.head = 130;
    expect(await step()).toMatchObject({ to: "confirmed" });
    expect(await stateOf()).toMatchObject({ tx_hash: TX_HASH, last_error: null, attempts: 0 });
  });

  it.each(["pending", "unknown"] as const)("keeps the failed receipt deadline across %s", async kind => {
    await step();
    chain.observeError = new Error("receipt unavailable");
    await step();
    chain.observeError = null;
    chain.observation = { kind };
    await sql`UPDATE chain.transactions SET submitted_at = now() - interval '2 hours' WHERE id = ${transactionId}`;
    expect(await step()).toMatchObject({ to: "submitted", waiting: true });
    await sql`UPDATE chain.transactions SET chain_search_failed_since = now() - interval '2 hours'
      WHERE id = ${transactionId} AND chain_search_failed_since IS NOT NULL`;
    expect(await step()).toMatchObject({ to: "reconciliation_required" });
  });

  it.each(["mined", "error"])("withdraws unsupported finality on %s without granting it back until receipt recovery", async kind => {
    await step();
    chain.head = 130;
    chain.observation = receipt(100, BLOCK_A);
    expect(await step()).toMatchObject({ to: "confirmed" });
    if (kind === "mined") chain.observation = { kind: "mined", blockNumber: 100, blockHash: BLOCK_A };
    else chain.observeError = new Error("unavailable");
    chain.canonical = BLOCK_A;
    chain.head = kind === "mined" ? 101 : 130;
    chain.finalized = kind === "mined" ? null : 99;
    expect(await step()).toMatchObject({ to: "included", waiting: true });
    expect(await stateOf()).toMatchObject({ confirmed_at: null, reorg_watch_until: null });
    expect(await sql`SELECT id FROM core.outbox WHERE aggregate_id = ${batchRowId} AND event_type = 'anchor.failed'`)
      .toHaveLength(1);
    chain.head = 130;
    chain.finalized = 120;
    expect(await step()).toMatchObject({ to: "included" });
    chain.observeError = null;
    chain.observation = receipt(100, BLOCK_A);
    expect(await step()).toMatchObject({ to: "confirmed" });
    expect(await stateOf()).toMatchObject({ last_error: null });
  });

  it.each([true, false])("checks mined coordinates without a receipt (moved=%s)", async moved => {
    await step();
    chain.head = 130;
    chain.observation = receipt(100, BLOCK_A);
    await step();
    chain.observation = { kind: "mined", blockNumber: moved ? 101 : 100, blockHash: moved ? BLOCK_B : BLOCK_A };
    chain.canonical = new Error("unavailable");
    expect(await step()).toMatchObject({ to: moved ? "reconciliation_required" : "confirmed" });
    expect(await sql`SELECT id FROM chain.reorg_events WHERE transaction_id = ${transactionId}`).toHaveLength(0);
  });

  it.each([true, false])("starts a deadline on returning to the mempool (recover=%s)", async recover => {
    await step();
    chain.head = 130;
    chain.observation = receipt(100, BLOCK_A);
    await step();
    chain.observation = { kind: "pending" };
    expect(await step()).toMatchObject({ to: "submitted", waiting: true });
    const expired = await sql`UPDATE chain.transactions SET chain_search_failed_since = now() - interval '2 hours'
      WHERE id = ${transactionId} AND chain_search_failed_since IS NOT NULL`;
    expect(expired.count).toBe(1);
    if (recover) chain.observation = receipt(100, BLOCK_A);
    expect(await step()).toMatchObject({ to: recover ? "confirmed" : "reconciliation_required" });
    if (recover) expect(await stateOf()).toMatchObject({ last_error: null });
  });

  it("bounds alternating inconsistent observations and failed canonical reads", async () => {
    await step();
    chain.observeError = new Error("inconsistent transaction receipt");
    await step();
    await sql`UPDATE chain.transactions SET chain_search_failed_since = now() - interval '2 hours'
      WHERE id = ${transactionId}`;
    chain.observeError = null;
    chain.observation = receipt(100, BLOCK_A);
    chain.canonical = new Error("RPC unavailable");
    expect(await step()).toMatchObject({ to: "reconciliation_required" });
  });

  it.each([true, false])("bounds sustained finality failure even across RPC error types (canonical first=%s)", async first => {
    await step();
    chain.observation = receipt(100, BLOCK_A);
    if (first) chain.canonical = new Error("unavailable");
    else chain.finalized = null;
    expect(await step()).toMatchObject({ waiting: true });
    await sql`UPDATE chain.transactions SET chain_search_failed_since = now() - interval '2 hours'
      WHERE id = ${transactionId}`;
    chain.finalized = null;
    chain.canonical = BLOCK_A;
    expect(await step()).toMatchObject({ to: "reconciliation_required" });
    expect(await sql`SELECT id FROM chain.reorg_events WHERE transaction_id = ${transactionId}`).toHaveLength(0);
  });

  it.each([100, 130])("withdraws a repeated block hash at a different height with head %i", async head => {
    await step();
    chain.head = head;
    chain.observation = receipt(100, BLOCK_A);
    expect(await step()).toMatchObject({ to: head === 100 ? "included" : "confirmed" });
    chain.observation = receipt(99, BLOCK_A);
    chain.originalBlock = BLOCK_A;
    chain.reads = [];
    expect(await step()).toMatchObject({ to: "reconciliation_required" });
    expect(chain.reads).toEqual(["canonical"]);
    expect(await stateOf()).toMatchObject({ confirmed_at: null, block_number: null });
    expect(await sql`SELECT id FROM chain.reorg_events WHERE transaction_id = ${transactionId}`).toHaveLength(0);
  });

  it.each([BLOCK_A, BLOCK_B, new Error("unavailable")])("checks stored inclusion on observation error (%s)", async hash => {
    await step();
    chain.observation = receipt(100, BLOCK_A);
    chain.head = 130;
    await step();
    chain.observeError = new Error("unreadable");
    chain.canonical = hash;
    expect(await step()).toMatchObject({ to: hash === BLOCK_B ? "reconciliation_required" : "confirmed" });
    const events = await sql`SELECT previous_block_hash FROM chain.reorg_events WHERE transaction_id = ${transactionId}`;
    expect(events).toEqual(hash === BLOCK_B ? [{ previous_block_hash: BLOCK_A }] : []);
  });

  it("keeps an unchanged confirmation eligible through a temporary canonical RPC outage", async () => {
    await step();
    chain.head = 130;
    chain.observation = receipt(100, BLOCK_A);
    await step();
    chain.canonical = new Error("RPC unavailable");
    expect(await step()).toMatchObject({ to: "confirmed", waiting: true });
    chain.canonical = BLOCK_A;
    expect(await step()).toMatchObject({ to: "confirmed" });
    const [row] = await sql`SELECT retry_after, chain_search_failed_since FROM chain.transactions WHERE id = ${transactionId}`;
    expect(row).toEqual({ retry_after: expect.any(Date), chain_search_failed_since: null });
  });

  it.each([
    ["included", "orphan"], ["confirmed", "orphan"],
    ["included", "reverted"], ["confirmed", "reverted"],
    ["confirmed", "finality unavailable after re-mining"],
  ])("revokes %s evidence on %s and preserves the previous block", async (state, cause) => {
    await step();
    chain.observation = receipt(100, BLOCK_A);
    chain.head = state === "included" ? 100 : 130;
    expect(await step()).toMatchObject({ to: state });
    const searches = chain.anchoredAsked.length;
    chain.anchoredError = new Error("replacement unavailable");
    if (cause === "orphan") {
      chain.canonical = BLOCK_B;
      if (chain.head === 100) chain.finalizedHash = BLOCK_B;
    }
    else if (cause === "reverted") chain.observation = receipt(101, BLOCK_B, "reverted");
    else {
      chain.observation = receipt(101, BLOCK_B);
      chain.finalized = null;
    }
    await step();
    expect(await stateOf()).toMatchObject({
      state: "reconciliation_required", confirmed_at: null, confirmations: 0,
      block_hash: null, block_number: null, reorg_watch_until: null,
    });
    expect(chain.anchoredAsked).toHaveLength(searches);
    expect((await step()).handled).toBe(false);
    const events = await sql`SELECT previous_block_hash, previous_block_number::int, detected_state
      FROM chain.reorg_events WHERE transaction_id = ${transactionId}`;
    expect(events).toEqual([{ previous_block_hash: BLOCK_A, previous_block_number: 100, detected_state: state }]);
  });

  it("revokes a confirmed proof when the re-mined event changes its manifest", async () => {
    await step();
    chain.observation = receipt(100, BLOCK_A);
    chain.head = 130;
    expect(await step()).toMatchObject({ to: "confirmed" });
    chain.observation = receipt(101, BLOCK_B, "success", {
      rootSubmissions: [{ batchId: caseBatchId, root: ROOT, manifestHash: BLOCK_B }],
    });
    expect(await step()).toMatchObject({ to: "reconciliation_required" });
    expect(await stateOf()).toMatchObject({ confirmed_at: null, confirmations: 0, block_number: null, block_hash: null });
    const events = await sql`SELECT previous_block_hash FROM chain.reorg_events WHERE transaction_id = ${transactionId}`;
    expect(events).toEqual([{ previous_block_hash: BLOCK_A }]);
  });

  it.each([true, false])("checks the competing hash before adoption (matching=%s)", async (matches) => {
    await step();
    chain.observation = receipt(100, BLOCK_A, "reverted");
    chain.finalized = null;
    const replacement = {
      root: ROOT, txHash: BLOCK_B, recordCount: 2, schemaVersion: "1",
      manifestHash: matches ? MANIFEST : BLOCK_A,
    };
    await sql`UPDATE chain.transactions SET submitted_at = now() - interval '2 hours' WHERE id = ${transactionId}`;
    chain.anchored = replacement;
    await stepCreOnce(sql, chain, config, log, async () => undefined);
    expect(await stateOf()).toMatchObject(matches
      ? { state: "submitted", tx_hash: BLOCK_B }
      : { state: "reconciliation_required", tx_hash: TX_HASH });
    if (matches) {
      const [replacementRow] = await sql`SELECT gas_used, effective_gas_price FROM chain.transactions WHERE id = ${transactionId}`;
      expect(replacementRow).toEqual({ gas_used: null, effective_gas_price: null });
      chain.observation = { kind: "unknown" };
      expect(await step()).toMatchObject({ to: "submitted" });
    }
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

  for (const kind of ["pending", "unknown"] as const) {
    const cases = [
      { hash: BLOCK_A, count: 0 },
      { hash: BLOCK_B, count: 1 },
      { hash: new Error("historical block unavailable"), count: 0 },
    ];
    it.each(cases.flatMap(item => [100, 102].map(head => ({ ...item, head }))))(
      `withdraws proof on ${kind} but records only verified displacement (%j)`, async ({ hash, count, head }) => {
        await step();
        chain.observation = receipt(100, BLOCK_A);
        chain.head = head;
        expect(await step()).toMatchObject({ to: head === 100 ? "included" : "confirmed" });
        chain.observation = { kind };
        chain.canonical = hash;
        chain.reads = [];
        await step();
        expect(chain.reads).toEqual(["canonical"]);
        const resumable = kind === "pending" && count === 1;
        expect(await stateOf()).toMatchObject({
          state: resumable ? "submitted" : "reconciliation_required",
          last_error: resumable ? expect.stringContaining("receipt_unavailable")
            : kind === "pending" ? "unverified_receipt_move" : "observed_block_disappeared",
          confirmed_at: null, block_hash: null, confirmations: 0,
        });
        const events = await sql`SELECT previous_block_hash FROM chain.reorg_events WHERE transaction_id = ${transactionId}`;
        expect(events).toHaveLength(count);
        expect(await sql`SELECT id FROM core.outbox WHERE aggregate_id = ${batchRowId} AND event_type = 'anchor.failed'`)
          .toHaveLength(head === 102 ? 1 : 0);
        if (count) expect(events[0]!.previous_block_hash).toBe(BLOCK_A);
      },
    );
  }

  it("accepts the largest database confirmation count and retries overflow on first and repeated checks", async () => {
    await step();
    chain.observation = receipt(100, BLOCK_A);
    chain.head = 100 + 2_147_483_647;
    expect(await step()).toMatchObject({ to: "submitted", reason: "invalid_chain_header", waiting: true });
    chain.head -= 1;
    expect(await step()).toMatchObject({ to: "confirmed" });
    expect((await stateOf()).confirmations).toBe(2_147_483_647);
    chain.head += 1;
    expect(await step()).toMatchObject({ to: "confirmed", reason: "invalid_chain_header", waiting: true });
    chain.finalized = 99;
    expect(await step()).toMatchObject({ to: "included", waiting: true });
    expect(await stateOf()).toMatchObject({ confirmed_at: null, confirmations: 0 });
    await sql`UPDATE chain.transactions SET chain_search_failed_since = now() - interval '2 hours'
      WHERE id = ${transactionId}`;
    expect(await step()).toMatchObject({ to: "reconciliation_required" });
  });

});
