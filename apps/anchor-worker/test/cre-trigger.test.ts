import { createHash } from "node:crypto";
import type postgres from "postgres";
import { generatePrivateKey, mnemonicToAccount, privateKeyToAccount } from "viem/accounts";
import { recoverMessageAddress, type Hex } from "viem";
import { afterEach, expect, it, vi } from "vitest";
import { checkWorkflowBinding, loadCreAnchorConfig } from "../src/anchor-config.js";
import { trackTransaction } from "../src/anchor-state.js";
import { stepCreOnce, type ChainClient } from "../src/anchor-submitter.js";
import { createCreTrigger, CreTriggerError } from "../src/cre-trigger.js";

const hash = (byte: string) => `0x${byte.repeat(32)}`;
const privateKey = generatePrivateKey();
const env = {
  DATABASE_URL: "postgres://fixture/db",
  CRE_CHAIN_RPC_URL: "https://rpc.example",
  CRE_CHAIN_ID: "97",
  CRE_RECEIVER_ADDRESS: `0x${"12".repeat(20)}`,
  CRE_WORKFLOW_BINDING: hash("23") + ":1",
  CRE_WORKFLOW_ID: "23".repeat(32),
  CRE_WORKFLOW_EPOCH: "1",
  CRE_TRIGGER_SIGNER_PRIVATE_KEY: privateKey,
};
const anvilAccountZeroKey = mnemonicToAccount("test ".repeat(11) + "junk").getHdKey().privateKey!;
const binding = { workflowId: env.CRE_WORKFLOW_ID, workflowEpoch: env.CRE_WORKFLOW_EPOCH };
const lookupToken = "r".repeat(43);
const batch = { batchId: hash("34"), root: hash("45"), manifestHash: hash("56"), recordCount: 2, schemaVersion: 1 };

afterEach(() => vi.unstubAllGlobals());

const readyQueue = async () => [{ ready: true }];

it.each([
  "http://02.gateway.zone-a.cre.chain.link",
  "https://user@02.gateway.zone-a.cre.chain.link",
  "https://gateway.cre.chain.link.example.org",
  "https://02.gateway.zone-a.cre.chain.link/api",
])("rejects unsafe CRE gateway %s", gateway => {
  expect(() => loadCreAnchorConfig({ ...env, CRE_GATEWAY_URL: gateway })).toThrow(/CRE_GATEWAY_URL/);
});

it("supports an alternate Chainlink gateway with the existing gateway as the default", () => {
  expect(loadCreAnchorConfig(env).creTrigger?.gateway.origin).toBe("https://01.gateway.zone-a.cre.chain.link");
  expect(loadCreAnchorConfig({ ...env, CRE_GATEWAY_URL: "" }).creTrigger?.gateway.origin).toBe("https://01.gateway.zone-a.cre.chain.link");
  expect(loadCreAnchorConfig({ ...env, CRE_GATEWAY_URL: "https://02.gateway.zone-a.cre.chain.link" }).creTrigger?.gateway.origin)
    .toBe("https://02.gateway.zone-a.cre.chain.link");
});

it.each([
  [{ CRE_CHAIN_ID: "56" }, /Invalid BSC CRE/],
  [{ CRE_RECEIVER_ADDRESS: `0x${"00".repeat(20)}` }, /Invalid BSC CRE/],
  [{ CRE_RECEIVER_ADDRESS: "0x12" }, /Invalid BSC CRE/],
  [{ CRE_TRIGGER_SIGNER_PRIVATE_KEY: "0x12" }, /not a valid secp256k1 key/],
  [{ CRE_TRIGGER_SIGNER_PRIVATE_KEY: `0x${Buffer.from(anvilAccountZeroKey).toString("hex")}` }, /public development key/],
  [{ CRE_CHAIN_RPC_URL: "" }, /CRE_CHAIN_RPC_URL/],
] satisfies [Partial<Record<keyof typeof env, string>>, RegExp][])("rejects unsafe CRE startup configuration", (override, message) => {
  expect(() => loadCreAnchorConfig({ ...env, ...override })).toThrow(message);
});

it.each(["http://rpc.example/private", "plain:http://rpc.example/private", "https://", "invalid"])(
  "rejects unsafe mainnet RPC settings without exposing the URL",
  rpc => {
    expect(() => loadCreAnchorConfig({ ...env, CHAIN_ID: "56", CRE_CHAIN_ID: "56", CRE_CHAIN_RPC_URL: rpc }))
      .toThrow(/^CRE_CHAIN_RPC_URL must be an HTTPS URL on BSC mainnet$/);
  },
);

it.each(["56", "97"])("requires 12 confirmations and finality for CRE on %s", chain => {
  const config = loadCreAnchorConfig({ ...env, CHAIN_ID: chain, CRE_CHAIN_ID: chain });
  expect(config.finalityTag).toBe("finalized");
  const check = (head: number, finalized: number) => trackTransaction({
    state: "submitted", recordedBlockNumber: null, recordedBlockHash: null,
    observation: {
      kind: "receipt", status: "success", blockNumber: 100, blockHash: hash("ab"),
      gasUsed: 1n, effectiveGasPrice: 1n, l1Fee: 0n, rootSubmissions: [],
    },
    headBlockNumber: head, finalizedBlockNumber: finalized, confirmationDepth: config.confirmationDepth,
    elapsedSinceSubmitMs: 0, dropTimeoutMs: config.dropTimeoutMs,
  }).nextState;
  expect(check(110, 100)).toBe("included");
  expect(check(111, 99)).toBe("included");
  expect(check(111, 100)).toBe("confirmed");
});

it.each(["not-a-url", "https://", "ftp://rpc.example"])("rejects invalid testnet RPC %s", rpc => {
  expect(() => loadCreAnchorConfig({ ...env, CRE_CHAIN_RPC_URL: rpc })).toThrow("valid HTTP or HTTPS URL");
});

it("holds mainnet delivery until the deployed workflow and live epoch agree", () => {
  const main = { ...env, CHAIN_ID: "56", CRE_CHAIN_ID: "56" };
  for (const value of ["", hash("00") + ":1", hash("23") + ":0", hash("23") + ":18446744073709551616"]) {
    expect(() => loadCreAnchorConfig({ ...main, CRE_WORKFLOW_BINDING: value })).toThrow(/CRE_WORKFLOW_BINDING/);
  }
  const { workflowBinding } = loadCreAnchorConfig(main);
  expect(() => checkWorkflowBinding(workflowBinding, { ...binding, workflowEpoch: "3" })).toThrow();
  expect(() => checkWorkflowBinding(workflowBinding, { ...binding, workflowId: "45".repeat(32) })).toThrow();
  checkWorkflowBinding(workflowBinding, binding);
});

it("requires matching Registry and CRE chains for mainnet delivery", () => {
  const main = { ...env, CHAIN_ID: "56", CRE_CHAIN_ID: "56" };
  expect(loadCreAnchorConfig(main)).toMatchObject({ chainId: 56, creTrigger: { chainId: 56 } });
  expect(() => loadCreAnchorConfig({ ...main, CHAIN_ID: "97" })).toThrow(/Invalid BSC/);
  expect(() => loadCreAnchorConfig({ ...main, CRE_CHAIN_ID: "97" })).toThrow(/Invalid BSC/);
  expect(() => loadCreAnchorConfig({ ...main, CRE_CHAIN_ID: "0x38" })).toThrow(/Invalid BSC/);
  expect(() => loadCreAnchorConfig({ ...main, CRE_TRIGGER_SIGNER_PRIVATE_KEY: `0x${Buffer.from(anvilAccountZeroKey).toString("hex")}` })).toThrow(/public development key/);
});

it("issues a distinct bearer credential for every reservation", () => {
  const config = loadCreAnchorConfig(env);
  const trigger = createCreTrigger({ ...config.creTrigger!, ...binding });
  const first = trigger.issueLookupToken();
  const second = trigger.issueLookupToken();
  expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(second).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(second).not.toBe(first);
});

it.each(["56", "97"])("signs the chain %s request and accepts the matching workflow acknowledgement", async (chainId) => {
  const config = loadCreAnchorConfig({ ...env, CHAIN_ID: chainId, CRE_CHAIN_ID: chainId });
  vi.stubGlobal("fetch", vi.fn(async (_url: URL, init: RequestInit) => {
    const body = String(init.body);
    const jwt = new Headers(init.headers).get("authorization")!.slice(7);
    const [header, claims, signature] = jwt.split(".") as [string, string, string];
    const payload = JSON.parse(Buffer.from(claims, "base64url").toString());
    expect(payload.digest).toBe("0x" + createHash("sha256").update(body).digest("hex"));
    expect(await recoverMessageAddress({
      message: `${header}.${claims}`,
      signature: `0x${Buffer.from(signature, "base64url").toString("hex")}` as Hex,
    })).toBe(privateKeyToAccount(privateKey).address);
    const request = JSON.parse(body);
    const orderedInput = Object.fromEntries(Object.entries(request.params.input).sort(([a], [b]) => a.localeCompare(b)));
    expect(body).toBe(JSON.stringify({ ...request, params: { ...request.params, input: orderedInput } }));
    expect(request.params.input).toEqual({
      batchId: batch.batchId, receiver: env.CRE_RECEIVER_ADDRESS, chainId, workflowEpoch: "1", lookupToken,
    });
    return Response.json({
      id: request.id,
      result: { status: "ACCEPTED", workflow_id: `0x${env.CRE_WORKFLOW_ID}`, workflow_execution_id: hash("67") },
    });
  }));
  await expect(createCreTrigger({ ...config.creTrigger!, workflowId: env.CRE_WORKFLOW_ID, workflowEpoch: env.CRE_WORKFLOW_EPOCH }).send(batch, lookupToken)).resolves.toBe(hash("67"));
  expect(config).not.toHaveProperty("signerPrivateKey");
});

it.each([[0, 4_200_000], [1, 4_200_000], [2, 4_200_000]])("reserves attempt %s with retry delay %s before sending HTTP", async (attempts, retryDelayMs) => {
  const config = loadCreAnchorConfig(env);
  const sqlStatements: string[] = [];
  let committed = false;
  let inTransaction = false;
  const row = {
    id: "transaction", state: "created", attempts, cre_send_ready: true, external_batch_id: batch.batchId,
    merkle_root: batch.root, manifest_hash: batch.manifestHash,
    record_count: batch.recordCount, schema_version: "1",
  };
  const tx = async (parts: TemplateStringsArray, ...values: unknown[]) => {
    const statement = parts.join("?").trim();
    sqlStatements.push(statement);
    if (statement.includes("attempts = attempts + 1")) expect(values.slice(0, 3)).toEqual([retryDelayMs, expect.stringMatching(/^[a-f0-9]{64}$/), 600_000]);
    return statement.startsWith("SELECT t.id") ? [row] : [];
  };
  const sql = Object.assign(readyQueue, {
    begin: async (run: (query: typeof tx) => Promise<unknown>) => {
      committed = false;
      inTransaction = true;
      const result = await run(tx);
      inTransaction = false;
      committed = true;
      return result;
    },
  }) as unknown as postgres.Sql;
  const anchoredBatch = vi.fn()
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ ...batch, schemaVersion: "1", txHash: hash("78") });
  const chain = { anchoredBatch } as unknown as ChainClient;
  const trigger = vi.fn(async () => {
    expect(committed).toBe(true);
    expect(sqlStatements.some(statement => statement.includes("attempts = attempts + 1"))).toBe(true);
    return hash("67");
  });
  const log = vi.fn();

  const prepareTrigger = async () => {
    expect(inTransaction).toBe(false);
    return { ...binding, send: trigger, issueLookupToken: () => lookupToken };
  };
  expect((await stepCreOnce(sql, chain, config, log, prepareTrigger)).to).toBe("created");
  expect(sqlStatements.some(statement => statement.includes("SET state = 'submitted'"))).toBe(false);
  expect((await stepCreOnce(sql, chain, config, log, async () => ({ ...binding, send: trigger, issueLookupToken: () => lookupToken }))).to).toBe("submitted");
  expect(trigger).toHaveBeenCalledTimes(1);
  expect(anchoredBatch).toHaveBeenCalledTimes(2);
});

it.each([
  { status: 429 as const, releases: true },
  { status: 401 as const, releases: true },
  { status: 503 as const, releases: false },
])("handles CRE gateway HTTP $status according to delivery certainty", async ({ status, releases }) => {
  const config = loadCreAnchorConfig(env);
  const release = vi.fn(async () => []);
  const tx = async (parts: TemplateStringsArray) => parts[0]?.trim().startsWith("SELECT t.id") ? [{
    id: "transaction", state: "created", attempts: 0, cre_send_ready: true, external_batch_id: batch.batchId,
    merkle_root: batch.root, manifest_hash: batch.manifestHash, record_count: 2, schema_version: "1",
  }] : [];
  const sql = Object.assign((parts: TemplateStringsArray, ...values: unknown[]) => {
    if (parts[0]?.startsWith("NOT EXISTS") || parts[0]?.startsWith("t.state =")) return [];
    if (parts[0]?.includes("SELECT EXISTS")) return readyQueue();
    expect(parts.join("?")).toContain("cre_lookup_hash = NULL");
    expect(parts.join("?")).not.toContain("attempts =");
    expect(values).toContain(config.dropTimeoutMs);
    expect(values).toContain(`cre_gateway_rejected:http_status:${status}`);
    expect(values).toContain(createHash("sha256").update(lookupToken).digest("hex"));
    return release();
  }, { begin: (run: (query: typeof tx) => Promise<unknown>) => run(tx) }) as unknown as postgres.Sql;
  const chain = { anchoredBatch: vi.fn().mockResolvedValue(null) } as unknown as ChainClient;
  const send = vi.fn().mockRejectedValue(new CreTriggerError(`http_status:${status}`));
  await stepCreOnce(sql, chain, config, vi.fn(), async () => ({ ...binding, send, issueLookupToken: () => lookupToken }));
  expect(release).toHaveBeenCalledTimes(releases ? 1 : 0);
});

it("adopts an in-flight batch while the receiver binding is unavailable", async () => {
  const config = loadCreAnchorConfig(env);
  const query = vi.fn(async (parts: TemplateStringsArray, ..._values: unknown[]) => {
    if (!parts[0]?.trim().startsWith("SELECT t.id")) return [];
    return [{
      id: "transaction", state: "created", attempts: 1, cre_send_ready: false, external_batch_id: batch.batchId,
      merkle_root: batch.root, manifest_hash: batch.manifestHash, record_count: 2, schema_version: "1",
    }];
  });
  const sql = Object.assign(readyQueue, { begin: (run: (tx: typeof query) => Promise<unknown>) => run(query) }) as unknown as postgres.Sql;
  const log = vi.fn();
  const chain = { anchoredBatch: vi.fn().mockResolvedValue({ ...batch, schemaVersion: "1", txHash: hash("78") }) } as unknown as ChainClient;
  await expect(stepCreOnce(sql, chain, config, log, async () => { throw new Error("RPC details"); }))
    .resolves.toMatchObject({ to: "submitted" });
  expect(query.mock.calls.some(([, ...values]) => values.includes(false))).toBe(true);
  expect(query.mock.calls.some(([parts]) => parts.join("").includes("attempts = attempts + 1"))).toBe(false);
  expect(log).toHaveBeenCalledWith({ level: "warn", msg: "anchor.cre.binding_unavailable" });
});

it.each([
  { reason: "batch_on_chain_with_different_commitment", anchored: { ...batch, manifestHash: hash("99"), txHash: hash("78") }, attempts: 0, count: 2 },
  { reason: "batch_on_chain_with_different_commitment", anchored: { ...batch, recordCount: 3, txHash: hash("78") }, attempts: 0, count: 2 },
  { reason: "batch_on_chain_with_different_commitment", anchored: { ...batch, schemaVersion: "2", txHash: hash("78") }, attempts: 0, count: 2 },
  { reason: "cre_trigger_attempts_exhausted", anchored: null, attempts: 3, count: 2 },
  { reason: "cre_gateway_rejected", anchored: null, attempts: 3, count: 2, lastError: "cre_gateway_rejected:http_status:401" },
  { reason: "invalid_cre_batch", anchored: null, attempts: 0, count: 0 },
])("requires reconciliation for $reason without contacting CRE", async ({ reason, anchored, attempts, count, lastError }) => {
  const config = loadCreAnchorConfig(env);
  const tx = async (parts: TemplateStringsArray) => parts[0]?.trim().startsWith("SELECT t.id") ? [{
    id: "transaction", state: "created", attempts, cre_send_ready: true, external_batch_id: batch.batchId,
    merkle_root: batch.root, manifest_hash: batch.manifestHash,
    record_count: count, schema_version: "1", last_error: lastError,
  }] : [];
  const sql = Object.assign(readyQueue, { begin: (run: (query: typeof tx) => Promise<unknown>) => run(tx) }) as unknown as postgres.Sql;
  const chain = { anchoredBatch: vi.fn().mockResolvedValue(anchored) } as unknown as ChainClient;
  const send = vi.fn();
  const issueLookupToken = vi.fn();
  await expect(stepCreOnce(sql, chain, config, vi.fn(), async () => ({ ...binding, send, issueLookupToken })))
    .resolves.toMatchObject({ to: "reconciliation_required", reason });
  expect(issueLookupToken).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});
