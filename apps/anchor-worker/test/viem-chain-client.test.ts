import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { encodeFunctionData, toFunctionSelector, toHex, decodeFunctionResult, encodeAbiParameters, parseAbiParameters, type Hex } from "viem";
import { createViemChainClient, RECONCILE_ABI } from "../src/viem-chain-client.js";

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
    signerPrivateKey: `0x${"11".repeat(32)}`,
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

describe("hasCode", () => {
  const ADDRESS = `0x${"0c".repeat(20)}`;

  it("is true only for an address holding code", async () => {
    answers = { eth_getCode: { result: "0x6080" } };
    await expect(client().hasCode(ADDRESS)).resolves.toBe(true);
    answers = { eth_getCode: { result: "0x" } };
    await expect(client().hasCode(ADDRESS)).resolves.toBe(false);
  });

  it("throws when the code cannot be read", async () => {
    answers = { eth_getCode: failing };
    await expect(client().hasCode(ADDRESS)).rejects.toThrow();
  });
});

describe("signerHasPendingTransactions", () => {
  const counts = (pending: number, latest: number) => (params: unknown[]): Answer => ({
    result: `0x${(params[1] === "pending" ? pending : latest).toString(16)}`,
  });

  it("is true only when the pending nonce is above the latest", async () => {
    answers = { eth_getTransactionCount: counts(8, 7) };
    await expect(client().signerHasPendingTransactions()).resolves.toBe(true);
    answers = { eth_getTransactionCount: counts(7, 7) };
    await expect(client().signerHasPendingTransactions()).resolves.toBe(false);
  });

  it("throws when the count cannot be read", async () => {
    answers = { eth_getTransactionCount: failing };
    await expect(client().signerHasPendingTransactions()).rejects.toThrow();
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

  function script(result: string, latestPaused = true) {
    const reads: string[] = [];
    answers = {
      eth_blockNumber: { result: "0x10" },
      eth_getBlockByNumber: ([tag]) => tag === "finalized" || tag === "0x10"
        ? { result: { number: "0x10", timestamp: "0x80", transactions: [] } } : notScripted,
      eth_getLogs: { result: [] },
      eth_call: ([input, tag]) => {
        const { to, data } = input as { to: string; data: string };
        if (to.toLowerCase() !== receiver) return notScripted;
        if (data === getBatch) {
          reads.push(`batch:${tag}`);
          return { result };
        }
        if (data !== toFunctionSelector("paused()")) return notScripted;
        reads.push(`paused:${tag}`);
        return { result: toHex(tag === "0x10" || latestPaused ? 1n : 0n, { size: 32 }) };
      },
    };
    return reads;
  }

  it("reconciles an existing commitment and refuses to move it", async () => {
    const reads = script(committed);
    const worker = client();
    await expect(worker.anchoredBatch(HASH, receiver)).resolves.toEqual({ root, manifestHash, recordCount: 3, txHash: null });
    await expect(worker.canMoveCreBatch!(HASH, receiver)).resolves.toBe(false);
    expect(reads.sort()).toEqual(["batch:0x10", "batch:latest", "paused:0x10"]);
  });

  it("requires an absent batch and a pause at finality and at the latest block", async () => {
    const worker = client();
    for (const paused of [false, true]) {
      const reads = script(empty, paused);
      await expect(worker.anchoredBatch(HASH, receiver)).resolves.toBeNull();
      await expect(worker.canMoveCreBatch!(HASH, receiver)).resolves.toBe(paused);
      expect(reads.sort()).toEqual(["batch:0x10", "batch:latest", "paused:0x10", "paused:latest"]);
    }
  });
});
