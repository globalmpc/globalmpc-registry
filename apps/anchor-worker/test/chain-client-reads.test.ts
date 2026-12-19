import { InvalidChainHeader } from "../src/anchor-state.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { encodeAbiParameters, encodeEventTopics } from "viem";
const rpc = vi.hoisted(() => ({
  getBlockNumber: vi.fn(),
  getLogs: vi.fn(),
  readContract: vi.fn(),
  getBlock: vi.fn(),
  getTransactionReceipt: vi.fn(),
  getTransaction: vi.fn(),
}));
vi.mock("viem", async (importOriginal) => ({
  ...(await importOriginal<typeof import("viem")>()),
  createPublicClient: () => rpc,
}));
import {
  createViemChainClient,
  findSubmissionHash,
  RECONCILE_ABI,
  rootSubmissionsOf,
  rpcAnswersBlockTag,
  type LogSearchReader,
} from "../src/viem-chain-client.js";
const options = {
  rpcUrl: "http://rpc.test",
  chainId: 31337,
  contractAddress: `0x${"cc".repeat(20)}` as `0x${string}`,
};
const txHash = `0x${"de".repeat(32)}`;
const blockHash = `0x${"ab".repeat(32)}`;
const otherHash = `0x${"cd".repeat(32)}`;
const input = {
  batchId: `0x${"11".repeat(32)}`,
  root: `0x${"22".repeat(32)}`,
  manifestHash: `0x${"33".repeat(32)}`,
  schemaVersion: "v1",
  recordCount: 3,
};
beforeEach(() => {
  for (const fn of Object.values(rpc)) fn.mockReset();
  rpc.getBlockNumber.mockResolvedValue(6000n);
});
it("reconciles existing batches from a chunked event search on the contract it is asked about", async () => {
  const chain = createViemChainClient(options);
  const other = `0x${"dd".repeat(20)}`;
  // Block n has timestamp 2n: the head is newer than the batch.
  rpc.getBlock.mockImplementation(async ({ blockNumber }: { blockNumber: bigint }) => ({
    number: blockNumber, hash: blockHash, timestamp: blockNumber * 2n,
  }));
  rpc.readContract
    .mockResolvedValueOnce({ submittedAt: 0n, root: "0x" + "00".repeat(32), manifestHash: "0x" + "00".repeat(32), recordCount: 0 })
    .mockResolvedValue({ submittedAt: 4000n, root: "0xABC", manifestHash: "0xDEF", recordCount: 2 });
  expect(await chain.anchoredBatch(input.batchId, other)).toBeNull();
  const event = { batchId: input.batchId, root: "0xabc", manifestHash: "0xdef", recordCount: 2, schemaVersion: "1" };
  const match = { address: other, transactionHash: txHash, args: event, blockHash, blockNumber: 2000n };
  for (const changed of [{ blockNumber: 1n }, { blockNumber: 6001n }, { blockNumber: 2001n }, { blockHash: otherHash }]) {
    rpc.getLogs.mockResolvedValueOnce([{ ...match, ...changed }]);
    await expect(chain.anchoredBatch(input.batchId, other)).rejects.toThrow(/inconsistent/i);
  }
  for (const changed of [{ manifestHash: "0xaaa" }, { recordCount: 3 }, { root: "0x999" }]) {
    rpc.getLogs.mockResolvedValueOnce([{ ...match, args: { ...event, ...changed } }]);
    await expect(chain.anchoredBatch(input.batchId, other)).rejects.toThrow("inconsistent");
  }
  for (const bad of ["0xdef", txHash + "00", txHash.slice(0, -1) + "g"]) {
    rpc.getLogs.mockResolvedValueOnce([{ ...match, transactionHash: bad }]);
    await expect(chain.anchoredBatch(input.batchId, other)).rejects.toThrow("inconsistent");
  }
  for (const conflicting of [{ ...match, transactionHash: "0x" + "ef".repeat(32) }, { ...match, args: { ...event, schemaVersion: "2" } }]) {
    rpc.getLogs.mockResolvedValueOnce([match, conflicting]);
    await expect(chain.anchoredBatch(input.batchId, other)).rejects.toThrow("Ambiguous");
  }
  rpc.getBlock.mockClear();
  rpc.getLogs.mockResolvedValue(Array(25).fill(match));
  expect(await chain.anchoredBatch(input.batchId, other)).toEqual({
    root: "0xabc",
    manifestHash: "0xdef",
    recordCount: 2,
    txHash,
    schemaVersion: "1",
  });
  expect(rpc.getBlock).toHaveBeenCalledTimes(1);
  // Both reads go to the contract asked about, not the configured one.
  expect(rpc.readContract).toHaveBeenLastCalledWith(expect.objectContaining({ address: other }));
  // The newest chunk first, at the public-RPC range size.
  expect(rpc.getLogs).toHaveBeenCalledWith(
    expect.objectContaining({ address: other, fromBlock: 1001n, toBlock: 6000n }),
  );
});
it("throws when the log search cannot be finished, instead of reporting the hash unknown", async () => {
  // A refused range or a rate limit is not proof of absence; the caller waits and asks again.
  const chain = createViemChainClient(options);
  rpc.getBlock.mockResolvedValue({ number: 100n, timestamp: 10n });
  rpc.readContract.mockResolvedValue({ submittedAt: 1n, root: "0xABC", manifestHash: "0xDEF", recordCount: 2 });
  rpc.getBlockNumber.mockResolvedValue(100n);
  rpc.getLogs.mockRejectedValue(new Error("429 Too Many Requests"));
  const onCommitment = vi.fn();
  await expect(chain.anchoredBatch(input.batchId, options.contractAddress, onCommitment)).rejects.toThrow("429");
  expect(onCommitment).toHaveBeenCalledOnce();
  rpc.getLogs.mockResolvedValue([]);
  rpc.getBlock.mockRejectedValue(new Error("429 Too Many Requests"));
  await expect(chain.anchoredBatch(input.batchId, options.contractAddress)).rejects.toThrow("429");
  for (const header of [{ number: 99n, timestamp: 10n }, { number: 100n }, { number: 100n, timestamp: -1n }]) {
    rpc.getBlock.mockResolvedValueOnce(header);
    await expect(chain.anchoredBatch(input.batchId, options.contractAddress)).rejects.toThrow(InvalidChainHeader);
  }
  // Completed and not found: null.
  rpc.getBlock.mockResolvedValue({ number: 100n, timestamp: 10n });
  await expect(chain.anchoredBatch(input.batchId, options.contractAddress)).resolves.toEqual({
    root: "0xabc",
    manifestHash: "0xdef",
    recordCount: 2,
    txHash: null,
  });
  expect(rpc.getLogs).toHaveBeenLastCalledWith(expect.objectContaining({ fromBlock: 0n }));
});
it("returns mined success and revert receipts without conflating them with pending", async () => {
  const chain = createViemChainClient(options);
  rpc.getTransactionReceipt.mockResolvedValue({
    transactionHash: txHash, logs: [],
    status: "success",
    blockNumber: 5n,
    blockHash,
    gasUsed: 21000n,
    effectiveGasPrice: 3n,
  });
  expect(await chain.observe(txHash)).toMatchObject({
    kind: "receipt",
    status: "success",
    blockNumber: 5,
  });
  rpc.getTransactionReceipt.mockResolvedValue({
    transactionHash: txHash, logs: [],
    status: "reverted",
    blockNumber: 6n,
    blockHash: otherHash,
    gasUsed: 22000n,
    effectiveGasPrice: 4n,
  });
  expect(await chain.observe(txHash)).toMatchObject({
    kind: "receipt",
    status: "reverted",
    blockNumber: 6,
  });
});

const receipt = {
  transactionHash: txHash, blockHash, blockNumber: 5n, status: "success", logs: [],
  gasUsed: 2n ** 63n - 1n, effectiveGasPrice: 2n ** 256n - 1n,
};

it("bounds receipt quantities before persistence", async () => {
  const chain = createViemChainClient(options);
  rpc.getTransactionReceipt.mockResolvedValueOnce(receipt);
  await expect(chain.observe(txHash)).resolves.toMatchObject({
    kind: "receipt", blockNumber: 5, gasUsed: receipt.gasUsed, effectiveGasPrice: receipt.effectiveGasPrice,
  });
  for (const patch of [
    { gasUsed: undefined }, { gasUsed: 1 }, { gasUsed: -1n }, { gasUsed: 2n ** 63n },
    { effectiveGasPrice: null }, { effectiveGasPrice: -1n }, { effectiveGasPrice: 2n ** 256n },
  ]) {
    rpc.getTransactionReceipt.mockResolvedValueOnce({ ...receipt, ...patch });
    await expect(chain.observe(txHash)).resolves.toMatchObject({
      kind: "receipt", blockHash, status: "success", ["gasUsed" in patch ? "gasUsed" : "effectiveGasPrice"]: null,
    });
  }
});

it("rejects receipts from another transaction or fork", async () => {
  const chain = createViemChainClient(options);
  rpc.getTransactionReceipt.mockResolvedValueOnce(receipt);
  await expect(chain.observe(otherHash)).rejects.toThrow("inconsistent transaction receipt");
  rpc.getTransactionReceipt.mockResolvedValueOnce({
    ...receipt, logs: [{ transactionHash: txHash, blockHash: otherHash, blockNumber: 5n }],
  });
  await expect(chain.observe(txHash)).resolves.toEqual({ kind: "disputed" });
  for (const patch of [
    { status: "reverted", blockHash: otherHash, logs: [{ transactionHash: txHash, blockHash, blockNumber: 5n }] },
    { blockHash: null }, { blockNumber: -1n }, { logs: [null] }, { logs: undefined },
  ]) {
    rpc.getTransactionReceipt.mockResolvedValueOnce({ ...receipt, ...patch });
    await expect(chain.observe(txHash)).resolves.toEqual({ kind: "disputed" });
  }
  rpc.getTransactionReceipt.mockResolvedValueOnce({
    ...receipt, logs: [{ transactionHash: txHash, blockHash, blockNumber: 5n, removed: true }],
  });
  await expect(chain.observe(txHash)).resolves.toEqual({ kind: "removed" });
});

describe("RootSubmitted in a receipt", () => {
  const topic = encodeEventTopics({ abi: RECONCILE_ABI, eventName: "RootSubmitted" })[0];
  const batch = `0x${"AB".repeat(32)}`;
  const root = `0x${"CD".repeat(32)}`;

  it("takes every RootSubmitted log with the address that emitted it, lowercase", () => {
    const data = encodeAbiParameters(
      [{ type: "bytes32" }, { type: "string" }, { type: "uint32" }, { type: "address" }],
      [input.manifestHash as `0x${string}`, "1", 2, options.contractAddress],
    );
    const commitment = { manifestHash: input.manifestHash, schemaVersion: "1", recordCount: 2 };
    const logs = [
      { address: options.contractAddress, topics: [topic, batch, root], data: "0x" },
      { address: options.contractAddress.toUpperCase().replace("0X", "0x"), topics: [topic, batch, root] },
      // Same event from another contract: kept with its address, for the caller to judge.
      { address: `0x${"DD".repeat(20)}`, topics: [topic, `0x${"01".repeat(32)}`, root] },
      // Another event of ours (e.g. Safe's ExecutionFailure is from the Safe, but any other topic).
      { address: options.contractAddress, topics: [`0x${"ee".repeat(32)}`, batch, root] },
      { address: options.contractAddress, topics: [topic] },
    ];
    expect(rootSubmissionsOf(logs.map(log => ({ data, ...log })))).toEqual([
      { contract: options.contractAddress, batchId: batch.toLowerCase(), root: root.toLowerCase(), ...commitment },
      { contract: `0x${"dd".repeat(20)}`, batchId: `0x${"01".repeat(32)}`, root: root.toLowerCase(), ...commitment },
    ]);
  });
});

describe("finality tag read", () => {
  it("answers at startup whether the node serves the tag with a numbered block", async () => {
    rpc.getBlock.mockResolvedValueOnce({ number: 77n, hash: blockHash, parentHash: otherHash }).mockResolvedValueOnce({ number: null });
    expect(await rpcAnswersBlockTag(options.rpcUrl, "finalized")).toBe(true);
    expect(rpc.getBlock).toHaveBeenLastCalledWith({ blockTag: "finalized" });
    expect(await rpcAnswersBlockTag(options.rpcUrl, "finalized")).toBe(false);
    for (const block of [{ number: 77n }, { number: 77n, hash: blockHash, parentHash: blockHash }]) {
      rpc.getBlock.mockResolvedValueOnce(block);
      expect(await rpcAnswersBlockTag(options.rpcUrl, "finalized")).toBe(false);
    }
    rpc.getBlock.mockRejectedValueOnce(new Error("unknown block tag"));
    await expect(rpcAnswersBlockTag(options.rpcUrl, "finalized")).rejects.toThrow("unknown block tag");
  });

  it("requires a canonical block hash for the exact requested height", async () => {
    const chain = createViemChainClient(options);
    const hash = `0x${"AB".repeat(32)}`;
    rpc.getBlock.mockResolvedValueOnce({ number: 77n, hash })
      .mockResolvedValueOnce({ number: 78n, hash })
      .mockResolvedValueOnce({ number: 77n, hash: null });
    expect(await chain.canonicalBlockHash(77)).toBe(hash.toLowerCase());
    expect(rpc.getBlock).toHaveBeenCalledWith({ blockNumber: 77n });
    await expect(chain.canonicalBlockHash(77)).rejects.toThrow("canonical");
    await expect(chain.canonicalBlockHash(77)).rejects.toThrow("canonical");
  });

  it("accepts a zero hash only for a genesis parent", async () => {
    const zero = "0x" + "00".repeat(32);
    const chain = createViemChainClient(options);
    rpc.getBlock.mockResolvedValueOnce({ number: 77n, hash: zero })
      .mockResolvedValueOnce({ number: 77n, hash: blockHash, parentHash: zero })
      .mockResolvedValueOnce({ number: 0n, hash: blockHash, parentHash: zero });
    await expect(chain.canonicalBlockHash(77)).rejects.toThrow("canonical");
    await expect(chain.finalizedBlock("finalized", 77)).rejects.toMatchObject({ partial: { parentHash: null } });
    await expect(chain.finalizedBlock("finalized", 0)).resolves.toMatchObject({ parentHash: zero });
  });

  it("asks the node for the tagged block", async () => {
    const header = { number: 77n, hash: blockHash, parentHash: otherHash };
    rpc.getBlock.mockResolvedValue(header);
    expect(await createViemChainClient(options).finalizedBlock("finalized", 76)).toEqual({ ...header, number: 77 });
    expect(rpc.getBlock).toHaveBeenCalledWith({ blockTag: "finalized" });
    expect(rpc.getBlock).toHaveBeenLastCalledWith({ blockNumber: 77n });
  });

  it.each([5, 76])("detects a noncanonical finalized block above receipt %i", async height => {
    rpc.getBlock.mockResolvedValueOnce({ number: 77n, hash: blockHash, parentHash: otherHash })
      .mockResolvedValueOnce({ number: 77n, hash: otherHash });
    const header = await createViemChainClient(options).finalizedBlock("finalized", height);
    expect(header.conflict).toBe(true);
    expect(rpc.getBlock).toHaveBeenLastCalledWith({ blockNumber: 77n });
  });

  it("retains the tagged header if the follow-up canonical check fails", async () => {
    rpc.getBlock.mockResolvedValueOnce({ number: 77n, hash: blockHash, parentHash: otherHash })
      .mockRejectedValueOnce(new Error("unavailable"));
    await expect(createViemChainClient(options).finalizedBlock("finalized", 5)).rejects.toMatchObject({
      partial: { number: 77, hash: blockHash, parentHash: otherHash },
    });
  });

  it("classifies malformed finalized headers separately from unavailable RPCs", async () => {
    const chain = createViemChainClient(options);
    rpc.getBlock.mockResolvedValueOnce({ number: 77n, hash: "0x123", parentHash: otherHash });
    await expect(chain.finalizedBlock("finalized", 76)).rejects.toMatchObject({
      partial: { number: 77, hash: null, parentHash: otherHash },
    });
    rpc.getBlock.mockResolvedValueOnce({ number: 77n, hash: blockHash, parentHash: blockHash });
    await expect(chain.finalizedBlock("finalized", 76)).rejects.toBeInstanceOf(InvalidChainHeader);
    rpc.getBlock.mockRejectedValueOnce(new Error("unavailable"));
    await expect(chain.finalizedBlock("finalized", 76)).rejects.not.toBeInstanceOf(InvalidChainHeader);
  });

  it("throws when the node returns no number", async () => {
    rpc.getBlock.mockResolvedValue({ number: null });
    await expect(createViemChainClient(options).finalizedBlock("finalized", 77)).rejects.toThrow(
      "no finalized block number",
    );
  });
});

describe("RootSubmitted log search", () => {
  /** A chain whose block n has timestamp n, with the batch's log at `logBlock` (or none). */
  function reader(head: bigint, logBlock: bigint | null) {
    const ranges: [bigint, bigint][] = [];
    const timestamps: bigint[] = [];
    const r: LogSearchReader = {
      headBlockNumber: async () => head,
      blockTimestamp: async (n) => {
        timestamps.push(n);
        return n;
      },
      submissionHashes: async (from, to) => {
        ranges.push([from, to]);
        return logBlock !== null && logBlock >= from && logBlock <= to ? ["0xABC"] : [];
      },
    };
    return { r, ranges, timestamps };
  }

  it("jumps from the head to a 5,000-block range containing the submission", async () => {
    const { r, ranges } = reader(20_000n, 9_000n);
    expect(await findSubmissionHash(r, 9_000n, 100_000)).toBe("0xabc");
    expect(ranges).toEqual([
      [15_001n, 20_000n],
      [5_001n, 10_000n],
    ]);
  });

  it("stops once a range starts before the batch was stored", async () => {
    // Stored at timestamp 12,000 but the log is not served: past the range that holds that block,
    // older ranges cannot hold it either.
    const { r, ranges } = reader(20_000n, null);
    expect(await findSubmissionHash(r, 12_000n, 100_000)).toBeNull();
    expect(ranges).toEqual([
      [15_001n, 20_000n],
      [10_001n, 15_000n],
    ]);
  });

  it("bounds slow historical searches before the worker heartbeat expires", async () => {
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    try {
      const { r } = reader(2_000_000n, 9_001n);
      r.blockTimestamp = async height => { now += 3_000; return height; };
      await expect(findSubmissionHash(r, 9_001n, 192_000)).rejects.toThrow("time budget exhausted");
      expect(now).toBe(15_000);
    } finally {
      clock.mockRestore();
    }
  });

  it("recovers an old commitment without scanning the entire intervening chain", async () => {
    const { r, ranges } = reader(2_000_000n, 9_001n);
    // Multiple blocks can have the same timestamp.
    r.blockTimestamp = async height => height / 10n;
    expect(await findSubmissionHash(r, 900n, 192_000)).toBe("0xabc");
    expect(ranges).toHaveLength(2);
    expect(ranges[1]![0]).toBeLessThanOrEqual(9_001n);
    expect(ranges[1]![1]).toBeGreaterThanOrEqual(9_001n);
  });

  it.each(["HTTP 429", "timeout", "unauthorized", "rate limit for block range exceeded"])(
    "backs off without splitting log queries on %s", async reason => {
      const { r } = reader(19_000n, 6_000n);
      const logs = vi.fn().mockRejectedValue(new Error(reason));
      r.submissionHashes = logs;
      await expect(findSubmissionHash(r, 6_000n, 192_000)).rejects.toThrow(reason);
      expect(logs).toHaveBeenCalledOnce();
    },
  );

  it.each([1n, 100n])("narrows rejected log ranges to a %s block provider limit", async limit => {
    const { r } = reader(100_000n, 94_000n);
    const logs = r.submissionHashes;
    r.submissionHashes = async (from, to, checkBudget) => {
      if (to - from + 1n > limit) throw new Error("block range limit exceeded for blocks 140042900 to 140047899");
      return logs(from, to, checkBudget);
    };
    expect(await findSubmissionHash(r, 94_000n, 192_000)).toBe("0xabc");
  });

  it("handles a single-block provider with ten blocks per timestamp", async () => {
    const { r } = reader(10_000n, 7_500n);
    r.blockTimestamp = async height => height / 10n;
    const logs = r.submissionHashes;
    r.submissionHashes = async (from, to, checkBudget) => {
      if (from !== to) throw new Error("block range limit exceeded");
      return logs(from, to, checkBudget);
    };
    expect(await findSubmissionHash(r, 750n, 192_000)).toBe("0xabc");
  });

  it("brackets a retained event when the stride reaches pruned genesis", async () => {
    const { r } = reader(19_000n, 6_000n);
    r.blockTimestamp = async height => {
      if (height < 5_500n) throw new Error("pruned");
      return height;
    };
    expect(await findSubmissionHash(r, 6_000n, 192_000)).toBe("0xabc");
  });

  it("searches newer equal-time logs before a pruned midpoint", async () => {
    const { r } = reader(10_000n, 7_501n);
    const logs = r.submissionHashes;
    r.blockTimestamp = async height => height / 2n;
    r.submissionHashes = async (from, to, checkBudget) => {
      if (from < 7_501n) throw new Error("pruned");
      return logs(from, to, checkBudget);
    };
    expect(await findSubmissionHash(r, 3_750n, 192_000)).toBe("0xabc");
  });

  it("recovers a retained event sharing its timestamp across a pruned range", async () => {
    const { r } = reader(20_000n, 12_500n);
    const logs = r.submissionHashes;
    r.blockTimestamp = async height => {
      if (height < 12_000n) throw new Error("pruned");
      return height / 2n;
    };
    r.submissionHashes = async (from, to, checkBudget) => {
      if (from < 12_000n) throw new Error("pruned");
      return logs(from, to, checkBudget);
    };
    expect(await findSubmissionHash(r, 6_250n, 192_000)).toBe("0xabc");
  });

  it.each([8_000n, 6_001n, 20_000n])("finds a nearby event with only %s retained blocks", async retention => {
    const head = 100_000_000n;
    const { r } = reader(head, head - 6_000n);
    r.blockTimestamp = async height => {
      if (height <= head - retention) throw new Error("pruned");
      return height;
    };
    expect(await findSubmissionHash(r, head - 6_000n, 192_000)).toBe("0xabc");
  });

  it.each([6_000n, 160_000n, 191_998n, 191_999n])("keeps available history within the retention window at distance %s", async gap => {
    const head = 100_000_000n;
    const { r, ranges, timestamps } = reader(head, head - gap);
    expect(await findSubmissionHash(r, head - gap, 192_000)).toBe("0xabc");
    expect([...timestamps, ...ranges.flat()].every(n => n >= head - 191_999n)).toBe(true);
  });

  it("skips intervening log ranges inside the recent window", async () => {
    const { r, ranges, timestamps } = reader(100_000_000n, 99_840_000n);
    expect(await findSubmissionHash(r, 99_840_000n, 192_000)).toBe("0xabc");
    expect(ranges).toHaveLength(2);
    expect(timestamps.length).toBeLessThan(20);
  });

  it.each([1, 999, 1_000, 4_999])("locates a historical event with a %i-block limit", async limit => {
    const { r, ranges } = reader(20_000n, 5_000n);
    expect(await findSubmissionHash(r, 5_000n, limit)).toBe("0xabc");
    for (const [from, to] of ranges) expect(to - from + 1n).toBeLessThanOrEqual(BigInt(limit));
  });

  it("stops at the lookback bound", async () => {
    const { r, ranges } = reader(20_000n, 1_000n);
    expect(await findSubmissionHash(r, 0n, 7_000)).toBeNull();
    expect(ranges).toEqual([
      [15_001n, 20_000n],
      [13_001n, 15_000n],
    ]);
  });

  it("does not report absence while the searched head is no newer than the batch", async () => {
    // getBatch answered from a node that has the block; getLogs from one behind it.
    const { r, ranges } = reader(10_000n, null);
    await expect(findSubmissionHash(r, 12_000n, 100_000)).rejects.toThrow("search incomplete");
    // Several blocks share a second, so a head at the batch's own second may precede it too.
    await expect(findSubmissionHash(reader(12_000n, null).r, 12_000n, 100_000)).rejects.toThrow(
      "search incomplete",
    );
    expect(ranges[0]).toEqual([5_001n, 10_000n]);
    // One block past it, a search that finds nothing is a completed one.
    await expect(findSubmissionHash(reader(12_001n, null).r, 12_000n, 100_000)).resolves.toBeNull();
  });

  it("propagates a failed range read instead of reporting absence", async () => {
    const { r } = reader(20_000n, null);
    r.submissionHashes = async () => {
      throw new Error("429 Too Many Requests");
    };
    await expect(findSubmissionHash(r, 12_000n, 100_000)).rejects.toThrow("429");
  });

  it("searches from genesis on a young chain", async () => {
    const { r, ranges } = reader(100n, null);
    expect(await findSubmissionHash(r, 0n, 100_000)).toBeNull();
    expect(ranges).toEqual([[0n, 100n]]);
  });
});
