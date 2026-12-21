import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { encodeFunctionData, toFunctionSelector, toHex, decodeFunctionResult, encodeAbiParameters, parseAbiParameters, type Hex } from "viem";
import { createViemChainClient, readCreReceiverBinding, RECONCILE_ABI } from "../src/viem-chain-client.js";

/**
 * Receipt lookup against a scripted JSON-RPC node.
 *
 * `unknown` means "the node does not know this transaction". The send ledger settles a send whose
 * nonce is taken and whose lookup says `unknown` — so an RPC failure read as `unknown` would
 * settle a send that was in fact mined, and its gas would never reach the ledger.
 */

type Answer = { result: unknown } | { error: { code: number; message: string } };

/** An answer, or one chosen by the call's params. */
type RpcMethod = "eth_call" | "eth_blockNumber" | "eth_getBlockByNumber" | "eth_getLogs"
  | "eth_getTransactionReceipt" | "eth_getTransactionByHash" | "eth_getCode" | "eth_getTransactionCount";
type ScriptedAnswer = Answer | ((params: unknown[]) => Answer);
let answers: Partial<Record<RpcMethod, ScriptedAnswer>> = {};
const notScripted: Answer = { error: { code: -32601, message: "not scripted" } };
const evaluate = (script: ScriptedAnswer | undefined, params: unknown[]): Answer =>
  (typeof script === "function" ? script(params) : script) ?? notScripted;

/** Remote method names never index a callable; each supported method has a fixed dispatch site. */
function answerFor(method: string, params: unknown[]): Answer {
  switch (method) {
    case "eth_call": return evaluate(answers.eth_call, params);
    case "eth_blockNumber": return evaluate(answers.eth_blockNumber, params);
    case "eth_getBlockByNumber": return evaluate(answers.eth_getBlockByNumber, params);
    case "eth_getLogs": return evaluate(answers.eth_getLogs, params);
    case "eth_getTransactionReceipt": return evaluate(answers.eth_getTransactionReceipt, params);
    case "eth_getTransactionByHash": return evaluate(answers.eth_getTransactionByHash, params);
    case "eth_getCode": return evaluate(answers.eth_getCode, params);
    case "eth_getTransactionCount": return evaluate(answers.eth_getTransactionCount, params);
    default: return notScripted;
  }
}
let server: Server;
let url: string;

beforeAll(async () => {
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      const call = JSON.parse(body) as { id: number; method: string; params: unknown[] };
      const answer = answerFor(call.method, call.params);
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ jsonrpc: "2.0", id: call.id, ...answer }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

const HASH = `0x${"44".repeat(32)}`;
const client = () =>
  createViemChainClient({
    rpcUrl: url,
    chainId: 31337,
    contractAddress: `0x${"cc".repeat(20)}`,
  });

const failing: Answer = { error: { code: -32000, message: "upstream unavailable" } };

describe("scripted RPC dispatch", () => {
  it.each(["constructor", "__proto__", "toString", "unknownRpc"])("rejects unrecognized method %s", async (method) => {
    answers = {};
    const response = await fetch(url, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params: [] }),
    });
    expect(await response.json()).toEqual({
      jsonrpc: "2.0", id: 7, error: { code: -32601, message: "not scripted" },
    });
  });

  it("passes params to a test-owned callback for an allowed RPC method", async () => {
    let calls = 0;
    answers = { eth_getTransactionCount: (params) => {
      calls += 1;
      expect(params).toEqual(["0x1234", "pending"]);
      return { result: "0x9" };
    } };
    const response = await fetch(url, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 8, method: "eth_getTransactionCount", params: ["0x1234", "pending"] }),
    });
    expect(await response.json()).toEqual({ jsonrpc: "2.0", id: 8, result: "0x9" });
    expect(calls).toBe(1);
  });
});

describe("observe", () => {
  it("only treats the requested unmined transaction as pending", async () => {
    const transaction = { hash: HASH, blockHash: null, blockNumber: null, transactionIndex: null };
    answers = { eth_getTransactionReceipt: { result: null }, eth_getTransactionByHash: { result: transaction } };
    await expect(client().observe(HASH)).resolves.toEqual({ kind: "pending" });
    answers.eth_getTransactionByHash = { result: { ...transaction, blockHash: HASH, blockNumber: "0x1" } };
    await expect(client().observe(HASH)).resolves.toEqual({ kind: "mined", blockNumber: 1, blockHash: HASH });
    answers.eth_getTransactionByHash = { result: { ...transaction, blockHash: HASH } };
    await expect(client().observe(HASH)).resolves.toEqual({ kind: "disputed" });
    answers.eth_getTransactionByHash = { result: { ...transaction, hash: "0x1234" } };
    await expect(client().observe(HASH)).rejects.toThrow("inconsistent transaction identity");
  });

  it("is unknown only when the node answers that it has neither receipt nor transaction", async () => {
    answers = {
      eth_getTransactionReceipt: { result: null },
      eth_getTransactionByHash: { result: null },
    };
    await expect(client().observe(HASH)).resolves.toEqual({ kind: "unknown" });
  });

  it("throws when the receipt lookup fails, instead of reading it as unknown", async () => {
    answers = { eth_getTransactionReceipt: failing, eth_getTransactionByHash: { result: null } };
    await expect(client().observe(HASH)).rejects.toThrow();
  });

  it("throws when the transaction lookup fails, instead of reading it as unknown", async () => {
    answers = { eth_getTransactionReceipt: { result: null }, eth_getTransactionByHash: failing };
    await expect(client().observe(HASH)).rejects.toThrow();
  });
});

it("reads the four commitment fields before and after Receiver upgrades", () => {
  const root = `0x${"ab".repeat(32)}` as const;
  const manifestHash = `0x${"cd".repeat(32)}` as const;
  const data = encodeAbiParameters(parseAbiParameters("bytes32, bytes32, uint32, uint64"), [root, manifestHash, 3, 123n]);
  const read = (data: Hex) => decodeFunctionResult({ abi: RECONCILE_ABI, functionName: "getBatch", data });
  const expected = { root, manifestHash, recordCount: 3, submittedAt: 123n };
  expect(read(data)).toEqual(expected);
  expect(read(`${data}${"0".repeat(128)}`)).toEqual(expected);
  expect(() => read(data.slice(0, -64) as Hex)).toThrow();
});

describe.each([4, 6])("Receiver with a %i-word getBatch response", words => {
  const receiver = `0x${"12".repeat(20)}`;
  const root = `0x${"ab".repeat(32)}` as const;
  const manifestHash = `0x${"cd".repeat(32)}` as const;
  const getBatch = encodeFunctionData({ abi: RECONCILE_ABI, functionName: "getBatch", args: [HASH as Hex] });
  const committed = encodeAbiParameters(parseAbiParameters("bytes32, bytes32, uint32, uint64"),
    [root, manifestHash, 3, 123n]) + "0".repeat((words - 4) * 64);
  const empty = `0x${"0".repeat(words * 64)}`;

  function callTag(input: unknown, selector: unknown) {
    if (selector && typeof selector === "object") {
      if (!("blockHash" in selector) || !("requireCanonical" in selector) || selector.requireCanonical !== true) return null;
      return selector.blockHash === HASH ? "0x10" : selector.blockHash === manifestHash ? "0x11" : null;
    }
    return selector === "latest" && (input as { data: string }).data === getBatch ? "latest" : null;
  }

  function script(result: string, latestPaused = true, finalizedPaused = true, canonical = HASH, latestEpoch = 1n, latestBatch = result) {
    const reads: string[] = [];
    answers = {
      eth_blockNumber: { result: "0x10" },
      eth_getBlockByNumber: ([tag]) => tag === "latest" || tag === "0x11"
        ? { result: { number: "0x11", hash: manifestHash, parentHash: HASH, timestamp: "0x81", transactions: [] } }
        : tag === "finalized" || tag === "0x10"
        ? { result: { number: "0x10", hash: tag === "finalized" ? HASH : canonical, parentHash: root, timestamp: "0x80", transactions: [] } } : notScripted,
      eth_getLogs: { result: [] },
      eth_call: ([input, selector]) => {
        const tag = callTag(input, selector);
        if (!tag) return notScripted;
        const { to, data } = input as { to: string; data: string };
        if (to.toLowerCase() !== receiver) return notScripted;
        if (data === getBatch) {
          reads.push(`batch:${tag}`);
          return { result: tag === "0x11" ? latestBatch : result };
        }
        if (data === toFunctionSelector("expectedWorkflowId()")) return { result: HASH };
        if (data === toFunctionSelector("workflowEpoch()")) {
          return { result: toHex(tag === "0x11" ? latestEpoch : 1n, { size: 32 }) };
        }
        if (data !== toFunctionSelector("paused()")) return notScripted;
        reads.push(`paused:${tag}`);
        return { result: toHex((tag === "0x10" ? finalizedPaused : latestPaused) ? 1n : 0n, { size: 32 }) };
      },
    };
    return reads;
  }

  it("pins live binding calls to the latest canonical hash", async () => {
    script(empty, false);
    expect(await readCreReceiverBinding(url, receiver as Hex)).toEqual({ workflowId: HASH.slice(2), workflowEpoch: "1" });
  });

  it("rejects distinct cutover heights with a shared parent", async () => {
    script(empty);
    answers.eth_getBlockByNumber = ([tag]) => ({ result: tag === "latest" || tag === "0x12"
      ? { number: "0x12", hash: manifestHash, parentHash: root, transactions: [] }
      : { number: "0x10", hash: HASH, parentHash: root, transactions: [] } });
    expect(await client().canMoveCreBatch!(HASH, receiver)).toBe(false);
  });

  it("reconciles an existing commitment and refuses to move it", async () => {
    const reads = script(committed);
    const worker = client();
    await expect(worker.anchoredBatch(HASH, receiver)).resolves.toEqual({ root, manifestHash, recordCount: 3, txHash: null });
    await expect(worker.canMoveCreBatch!(HASH, receiver)).resolves.toBe(false);
    expect(reads.sort()).toEqual(["batch:0x10", "batch:latest", "paused:0x10"]);
  });

  it("does not authorize a send or a move on a partially empty commitment", async () => {
    script(encodeAbiParameters(parseAbiParameters("bytes32, bytes32, uint32, uint64"),
      [toHex(0n, { size: 32 }), manifestHash, 3, 0n]) + "0".repeat((words - 4) * 64));
    const worker = client();
    let observed = false;
    await expect(worker.anchoredBatch(HASH, receiver, () => { observed = true; })).rejects.toThrow("Inconsistent empty");
    expect(observed).toBe(true);
    await expect(worker.canMoveCreBatch!(HASH, receiver)).rejects.toThrow("Inconsistent empty");
  });

  it("refuses cutover after a pause cycle or a new commitment", async () => {
    script(empty, true, true, HASH, 3n);
    await expect(client().canMoveCreBatch!(HASH, receiver)).resolves.toBe(false);
    script(empty, true, true, HASH, 1n, committed);
    await expect(client().canMoveCreBatch!(HASH, receiver)).resolves.toBe(false);
  });

  it("refuses cutover if the finalized block changes after the pinned reads", async () => {
    script(empty, true, true, manifestHash);
    await expect(client().canMoveCreBatch!(HASH, receiver)).resolves.toBe(false);
  });

  it("refuses cutover when a pause at latest has not finalized", async () => {
    const reads = script(empty, true, false);
    await expect(client().canMoveCreBatch!(HASH, receiver)).resolves.toBe(false);
    expect(reads.sort()).toEqual(["batch:0x10", "paused:0x10"]);
  });

  it("requires an absent batch and a pause at finality and at the latest block", async () => {
    const worker = client();
    for (const paused of [false, true]) {
      const reads = script(empty, paused);
      await expect(worker.anchoredBatch(HASH, receiver)).resolves.toBeNull();
      await expect(worker.canMoveCreBatch!(HASH, receiver)).resolves.toBe(paused);
      expect(reads.sort()).toEqual(["batch:0x10", "batch:0x11", "batch:latest", "paused:0x10", "paused:0x11"]);
    }
  });
});
