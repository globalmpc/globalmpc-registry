import {
  createPublicClient,
  decodeEventLog,
  http,
  parseAbi,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
} from "viem";
import {
  type AnchoredBatch,
  type ChainClient,
} from "./anchor-submitter.js";
import { InvalidChainHeader, type Observation } from "./anchor-state.js";

function isHash(value: unknown, allowZero = false): value is Hex {
  return typeof value === "string" && /^0x[0-9a-fA-F]{64}$/.test(value) && (allowZero || !/^0x0+$/.test(value));
}

function emptyCommitment(batch: { root: string; manifestHash: string; recordCount: number; submittedAt: bigint }, onCommitment?: () => void) {
  if (batch.submittedAt === 0n && batch.recordCount === 0 && /^0x0{64}$/.test(batch.root) && /^0x0{64}$/.test(batch.manifestHash)) return true;
  onCommitment?.();
  if (batch.submittedAt === 0n || batch.recordCount === 0 || /^0x0{64}$/.test(batch.root) || /^0x0{64}$/.test(batch.manifestHash)) {
    throw new Error("Inconsistent empty Receiver commitment");
  }
  return false;
}

const LOG_SEARCH_CHUNK_BLOCKS = 5_000;
/** Read side used for reconciliation: `getBatch` and the `RootSubmitted` event. */
export const RECONCILE_ABI = [
  {
    type: "function",
    name: "getBatch",
    stateMutability: "view",
    inputs: [{ name: "batchId", type: "bytes32" }],
    outputs: [
      {
        name: "",
        type: "tuple",
        components: [
          { name: "root", type: "bytes32" },
          { name: "manifestHash", type: "bytes32" },
          { name: "recordCount", type: "uint32" },
          { name: "submittedAt", type: "uint64" },
        ],
      },
    ],
  },
  {
    type: "event",
    name: "RootSubmitted",
    inputs: [
      { name: "batchId", type: "bytes32", indexed: true },
      { name: "root", type: "bytes32", indexed: true },
      { name: "manifestHash", type: "bytes32", indexed: false },
      { name: "schemaVersion", type: "string", indexed: false },
      { name: "recordCount", type: "uint32", indexed: false },
      { name: "submitter", type: "address", indexed: false },
    ],
  },
] as const;

export interface ViemChainClientOptions {
  readonly rpcUrl: string;
  readonly chainId: number;
  readonly contractAddress: Hex;
  readonly logLookbackBlocks?: number;
}

/**
 * The `RootSubmitted` logs in a receipt, with the address that emitted each, lowercase.
 *
 * Not filtered by contract here: which contract counts is the tracked row's decision — the one
 * recorded with its hash, not this worker's current configuration — so the caller filters.
 */
export function rootSubmissionsOf(
  logs: readonly { readonly address: string; readonly topics: readonly (string | null)[]; readonly data: string }[],
): Extract<Observation, { kind: "receipt" }>["rootSubmissions"] {
  return logs.flatMap((log) => {
    if (log.topics.length !== 3 || log.topics.some(topic => !topic)) return [];
    try {
      const { args } = decodeEventLog({
        abi: RECONCILE_ABI, eventName: "RootSubmitted", strict: true,
        topics: log.topics as [Hex, Hex, Hex], data: log.data as Hex,
      });
      return [{
        contract: log.address.toLowerCase(),
        batchId: args.batchId.toLowerCase(),
        root: args.root.toLowerCase(),
        manifestHash: args.manifestHash.toLowerCase(),
        recordCount: args.recordCount,
        schemaVersion: args.schemaVersion,
      }];
    } catch {
      // Unrelated or malformed logs cannot prove delivery.
      return [];
    }
  });
}

// A range retry cannot repair transport, authorization or quota failures.
function restrictedHistory(error: unknown, logs = false): boolean {
  if (!(error instanceof Error) || error instanceof InvalidChainHeader) return false;
  const message = error.message;
  if (("status" in error && error.status === 429) || ("code" in error && error.code === 429)) return false;
  if (/\b(?:http|status(?: code)?)[: ]+429\b|rate.limit|too many requests|quota|timeout|timed out|unauthorized|forbidden/i.test(message)) return false;
  return /\bpruned\b|history (?:is )?(?:unavailable|expired)|historical (?:data|state) (?:is )?unavailable/i.test(message) ||
    (logs && /block range (?:limit|too|exceed|is too)|too many (?:results|logs)|query returned more than|response size exceeded/i.test(message));
}

/** The reads `findSubmissionHash` makes; split out so the search can be tested on its own. */
export interface LogSearchReader {
  headBlockNumber(): Promise<bigint>;
  blockTimestamp(blockNumber: bigint): Promise<bigint>;
  /** Hashes of `RootSubmitted` logs for the batch in [fromBlock, toBlock]. */
  submissionHashes(fromBlock: bigint, toBlock: bigint, checkBudget: () => void): Promise<readonly string[]>;
}

/**
 * Hash of the transaction that stored a batch, from its `RootSubmitted` log; null only when a
 * completed search found none.
 *
 * Searches from the head backwards in `LOG_SEARCH_CHUNK_BLOCKS` ranges — public RPCs refuse wide
 * `eth_getLogs` ranges — and stops as soon as the log cannot be further back:
 *
 * - the contract stored the batch in a block with timestamp `submittedAt`, and timestamps never
 *   decrease, so once a searched range starts at a block older than that, the block was in it;
 * - at `lookbackBlocks`, a bound on the log ranges scanned around the submission time.
 *
 * Absence is concluded only when the searched head is newer than `submittedAt`. Behind a load
 * balancer `getBatch` and `eth_getLogs` can reach different nodes; one that lags has not yet seen
 * the block that stored the batch, and several blocks can share a second, so a head
 * at that very second may still precede it. Such a search throws, like a failed or refused read:
 * none of them is proof of absence, and the caller waits and asks again instead of handing a batch
 * that is on chain to a person.
 */
export async function findSubmissionHash(
  reader: LogSearchReader,
  submittedAt: bigint,
  lookbackBlocks: number,
): Promise<string | null> {
  // Leave room for the current RPC, the DB retry update and the worker heartbeat.
  const deadline = performance.now() + 15_000;
  function checkBudget() {
    if (performance.now() >= deadline) throw new Error("RootSubmitted search time budget exhausted");
  }
  const timestamp = (height: bigint) => {
    checkBudget();
    return reader.blockTimestamp(height);
  };
  const head = await reader.headBlockNumber();
  const span = BigInt(lookbackBlocks);
  const windowStart = (end: bigint) => end >= span ? end - span + 1n : 0n;
  let oldest = windowStart(head);
  const chunk = BigInt(Math.min(LOG_SEARCH_CHUNK_BLOCKS, lookbackBlocks));
  if (chunk <= 0n) throw new RangeError("Log lookback must be positive");
  const notFound = async (): Promise<null> => {
    if ((await timestamp(head)) <= submittedAt) {
      throw new Error(
        `RootSubmitted search incomplete: the node's head block ${head} is not newer than the batch`,
      );
    }
    return null;
  };
  // A log provider can retain less history than its header endpoint. Search
  // newer halves first, never counting a failed range as evidence of absence.
  async function retainedTimestamp(height: bigint) {
    try {
      return await timestamp(height);
    } catch (error) {
      if (!restrictedHistory(error)) throw error;
      return null;
    }
  }
  // Keep a hard request bound even for malformed providers with constant timestamps.
  let splits = 0;
  async function search(from: bigint, to: bigint): Promise<string | undefined> {
    if (from > to) return undefined;
    checkBudget();
    try {
      const hashes = new Set((await reader.submissionHashes(from, to, checkBudget)).map(hash => hash.toLowerCase()));
      if (hashes.size > 1) throw new Error("Ambiguous RootSubmitted transaction hashes");
      return hashes.values().next().value;
    } catch (error) {
      if (!restrictedHistory(error, true) || from === to || ++splits > 64) throw error;
      return searchHalves(from, to);
    }
  }
  async function searchHalves(from: bigint, to: bigint): Promise<string | undefined> {
    const mid = (from + to) / 2n;
    if (submittedAt > 0n) {
      const start = await retainedTimestamp(from);
      if (start !== null && start > submittedAt) return undefined;
      const end = await retainedTimestamp(to);
      if (end !== null && end < submittedAt) return undefined;
      const time = mid === from ? start : await retainedTimestamp(mid);
      if (time !== null && time < submittedAt) return search(mid + 1n, to);
      if (time !== null && time > submittedAt) return search(from, mid - 1n);
    }
    return (await search(mid + 1n, to)) ?? search(from, mid);
  }

  async function retainedBracket(low: bigint, high: bigint) {
    // A stride can cross the provider retention boundary. Find a readable
    // lower bracket without treating unavailable history as absence.
    let unavailable = low;
    let newer = high + 1n;
    while (newer - unavailable > 1n) {
      checkBudget();
      const mid = (newer + unavailable) / 2n;
      const time = await retainedTimestamp(mid);
      if (time === null) unavailable = mid;
      else if (time > submittedAt) newer = mid;
      else {
        return { low: mid, lowerTime: time, high: newer - 1n };
      }
    }
    return undefined;
  }

  async function historicalRange(from: bigint) {
    // Bracket nearby commitments before requesting older archive headers.
    let high = from - 1n;
    let floor = oldest < from ? oldest : 0n;
    let stride = chunk;
    let low = from;
    let lowerTime = 0n;
    for (;;) {
      low = low - stride > floor ? low - stride : floor;
      try {
        lowerTime = await timestamp(low);
      } catch (error) {
        if (!restrictedHistory(error)) throw error;
        const bracket = await retainedBracket(low, high);
        if (!bracket) throw error;
        ({ low, high, lowerTime } = bracket);
      }
      if (low === 0n || lowerTime <= submittedAt) break;
      high = low - 1n;
      if (low === floor) floor = 0n;
      stride *= 2n;
    }
    const lowerBound = low;
    while (high - low >= chunk) {
      const mid = (low + high + 1n) / 2n;
      if (await timestamp(mid) <= submittedAt) low = mid;
      else high = mid - 1n;
    }
    const start = windowStart(high);
    return {
      high,
      oldest: lowerBound > start && lowerTime < submittedAt ? lowerBound : start,
      retainedFloor: lowerTime === submittedAt ? lowerBound : 0n,
    };
  }

  let retainedFloor = 0n;
  let to = head;
  for (;;) {
    const floor = retainedFloor <= to && retainedFloor > oldest ? retainedFloor : oldest;
    const from = to - chunk + 1n > floor ? to - chunk + 1n : floor;
    const hash = await search(from, to);
    if (hash) return hash.toLowerCase();
    if (from === 0n) return notFound();
    if ((await timestamp(from)) < submittedAt) return notFound();
    // A manual retry can be older than the entire log window. The Receiver records
    // block.timestamp. Narrow the last possible matching height to one log range.
    // Continue backwards if that second also spans the preceding range.
    if (to === head && submittedAt > 0n) {
      ({ high: to, oldest, retainedFloor } = await historicalRange(from));
      continue;
    }
    if (from === oldest) return notFound();
    to = from - 1n;
  }
}

const CRE_RECEIVER_CONFIG_ABI = parseAbi([
  "function expectedWorkflowId() view returns (bytes32)",
  "function workflowEpoch() view returns (uint64)",
  "function paused() view returns (bool)",
]);

export async function readCreReceiverBinding(
  rpcUrl: string,
  address: Hex,
): Promise<{ workflowId: string; workflowEpoch: string }> {
  const client = createPublicClient({ transport: http(rpcUrl, { timeout: 5_000, retryCount: 0 }) });
  const { hash } = await client.getBlock({ blockTag: "latest" });
  if (!isHash(hash)) throw new InvalidChainHeader("Missing Receiver binding block hash");
  const read = { address, abi: CRE_RECEIVER_CONFIG_ABI, blockHash: hash, requireCanonical: true } as const;
  const [configuredWorkflow, epoch, paused] = await Promise.all([
    client.readContract({ ...read, functionName: "expectedWorkflowId" }),
    client.readContract({ ...read, functionName: "workflowEpoch" }),
    client.readContract({ ...read, functionName: "paused" }),
  ]);
  if (paused || /^0x0+$/.test(configuredWorkflow) || epoch === 0n) {
    throw new Error("CRE receiver is paused or its workflow is unconfigured");
  }
  return { workflowId: configuredWorkflow.slice(2).toLowerCase(), workflowEpoch: epoch.toString() };
}

export function createViemChainClient(options: ViemChainClientOptions): ChainClient {
  const transport = http(options.rpcUrl, { timeout: 5_000, retryCount: 0 });
  const chain = {
    id: options.chainId,
    name: `chain-${options.chainId}`,
    nativeCurrency: { name: "native", symbol: "NATIVE", decimals: 18 },
    rpcUrls: { default: { http: [options.rpcUrl] } },
  } as const;

  const publicClient: PublicClient = createPublicClient({ transport, chain });
  const lookbackBlocks = options.logLookbackBlocks ?? 192_000;

  /**
   * Hash of the transaction that stored `batchId` on `contract`, from its `RootSubmitted` log.
   * A failed read throws: a refused range is not proof of absence.
   */
  async function findSubmission(
    contract: Hex,
    batchId: Hex,
    batch: { submittedAt: bigint; root: Hex; manifestHash: Hex; recordCount: number },
  ): Promise<Pick<AnchoredBatch, "txHash" | "schemaVersion">> {
    let schemaVersion: string | undefined;
    const txHash = await findSubmissionHash(
      {
        headBlockNumber: () => publicClient.getBlockNumber(),
        blockTimestamp: async (blockNumber) => {
          const block = await publicClient.getBlock({ blockNumber });
          if (block.number !== blockNumber || typeof block.timestamp !== "bigint" || block.timestamp < 0n) {
            throw new InvalidChainHeader("Invalid historical block height or timestamp");
          }
          return block.timestamp;
        },
        submissionHashes: async (fromBlock, toBlock, checkBudget) => {
          const logs = await publicClient.getLogs({
            address: contract,
            event: RECONCILE_ABI[1],
            strict: true,
            args: { batchId },
            fromBlock,
            toBlock,
          });
          const first = logs[0];
          if (!first) return [];
          for (const log of logs) {
            // getBatch and getLogs may see different forks. Retry inconsistent reads
            // before associating any transaction hash with the stored commitment.
            const event = log.args;
            if (typeof log.blockNumber !== "bigint" || log.blockNumber < fromBlock || log.blockNumber > toBlock
              || !isHash(log.blockHash) || !isHash(log.transactionHash) || log.removed || log.address.toLowerCase() !== contract.toLowerCase()
              || event.batchId.toLowerCase() !== batchId.toLowerCase()
              || event.root.toLowerCase() !== batch.root.toLowerCase()
              || event.manifestHash.toLowerCase() !== batch.manifestHash.toLowerCase()
              || event.recordCount !== batch.recordCount) {
              throw new Error("inconsistent Receiver batch and RootSubmitted event");
            }
            if (log.blockNumber !== first.blockNumber || log.blockHash.toLowerCase() !== first.blockHash.toLowerCase()
              || log.transactionHash.toLowerCase() !== first.transactionHash.toLowerCase()
              || event.schemaVersion !== first.args.schemaVersion || event.submitter !== first.args.submitter) {
              throw new Error("Ambiguous RootSubmitted events");
            }
          }
          checkBudget();
          const header = await publicClient.getBlock({ blockNumber: first.blockNumber });
          if (header.number !== first.blockNumber || header.timestamp !== batch.submittedAt
            || header.hash?.toLowerCase() !== first.blockHash.toLowerCase()) {
            throw new Error("Inconsistent RootSubmitted block");
          }
          schemaVersion = first.args.schemaVersion;
          return [first.transactionHash];
        },
      },
      batch.submittedAt,
      lookbackBlocks,
    );
    return schemaVersion === undefined ? { txHash } : { txHash, schemaVersion };
  }

  async function canonicalBlockHash(height: number) {
    const blockNumber = BigInt(height);
    const block = await publicClient.getBlock({ blockNumber });
    if (block.number !== blockNumber || !isHash(block.hash)) {
      throw new InvalidChainHeader("Missing canonical block at the receipt height");
    }
    return block.hash.toLowerCase();
  }

  async function checkedHeader(tag: "finalized" | "latest") {
    const block = await publicClient.getBlock({ blockTag: tag });
    return validateHeader(block, tag);
  }

  return {
    async headBlockNumber() {
      const height = Number(await publicClient.getBlockNumber());
      if (!Number.isSafeInteger(height) || height < 0) throw new InvalidChainHeader("Invalid head height");
      return height;
    },
    canonicalBlockHash,
    async finalizedBlock(tag, receiptHeight) {
      const header = await checkedHeader(tag);
      const { number } = header;
      // For separate blocks, verify both endpoints of the provider's canonical view.
      // The configured RPC remains the trust boundary for intervening ancestry.
      if (number > receiptHeight) {
        const canonical = await canonicalBlockHash(number).catch(() => {
          throw new InvalidChainHeader("Cannot verify finalized header", header);
        });
        if (canonical !== header.hash) return { ...header, conflict: true };
      }
      return header;
    },
    async canMoveCreBatch(batchId, receiver) {
      const address = receiver as Hex;
      async function readPausedEpoch(blockHash: Hex) {
        const read = { address, blockHash, requireCanonical: true, abi: CRE_RECEIVER_CONFIG_ABI } as const;
        const [paused, epoch, batch] = await Promise.all([
          publicClient.readContract({ ...read, functionName: "paused" }),
          publicClient.readContract({ ...read, functionName: "workflowEpoch" }),
          publicClient.readContract({ ...read, abi: RECONCILE_ABI, functionName: "getBatch", args: [batchId as Hex] }),
        ]);
        return paused && emptyCommitment(batch) ? epoch : 0n;
      }
      const finalized = await checkedHeader("finalized");
      const epoch = await readPausedEpoch(finalized.hash);
      if (!epoch) return false;
      const latest = await checkedHeader("latest");
      if (latest.number < finalized.number ||
          latest.hash === finalized.parentHash ||
          (latest.number === finalized.number) !== (latest.parentHash === finalized.parentHash) ||
          (latest.number === finalized.number) !== (latest.hash === finalized.hash) ||
          (latest.number === finalized.number + 1) !== (latest.parentHash === finalized.hash)) return false;
      if (await readPausedEpoch(latest.hash) !== epoch) return false;
      return await canonicalBlockHash(latest.number) === latest.hash &&
        await canonicalBlockHash(finalized.number) === finalized.hash;
    },

    async anchoredBatch(batchId: string, contractAddress: string, onCommitment?: () => void): Promise<AnchoredBatch | null> {
      // A failed read throws, here and in the log search: without an answer the caller must not
      // send, and must not hand a batch that may be on chain to a person either.
      const batch = await publicClient.readContract({
        address: contractAddress as Hex,
        abi: RECONCILE_ABI,
        functionName: "getBatch",
        args: [batchId as Hex],
      });
      if (emptyCommitment(batch, onCommitment)) return null;
      return {
        root: batch.root.toLowerCase(),
        manifestHash: batch.manifestHash.toLowerCase(),
        recordCount: batch.recordCount,
        ...await findSubmission(contractAddress as Hex, batchId as Hex, batch),
      };
    },
    async observe(txHash: string): ReturnType<ChainClient["observe"]> {
      // Only the node's answer "not found" becomes `pending` or `unknown`. Any other failure
      // propagates so RPC failures cannot be mistaken for missing transactions.
      let receipt;
      try {
        receipt = await publicClient.getTransactionReceipt({ hash: txHash as Hex });
      } catch (error) {
        if (!(error instanceof TransactionReceiptNotFoundError)) throw error;
      }
      if (receipt) return observeReceipt(receipt, txHash);

      // No receipt — still in the mempool, or unknown to the node. Telling the two apart
      // requires looking up the transaction itself.
      try {
        const transaction = await publicClient.getTransaction({ hash: txHash as Hex });
        if (!isHash(transaction.hash) || transaction.hash.toLowerCase() !== txHash.toLowerCase()) {
          throw new Error("inconsistent transaction identity");
        }
        if (transaction.blockHash !== null || transaction.blockNumber !== null || transaction.transactionIndex !== null) {
          if (!isHash(transaction.blockHash) || !validBlockNumber(transaction.blockNumber)) {
            return { kind: "disputed" };
          }
          return { kind: "mined", blockNumber: Number(transaction.blockNumber), blockHash: transaction.blockHash.toLowerCase() };
        }
        return { kind: "pending" };
      } catch (error) {
        if (error instanceof TransactionNotFoundError) return { kind: "unknown" };
        throw error;
      }
    },
  };
}

/** Chain id the endpoint reports (`eth_chainId`). Checked once at startup. */
export async function rpcChainId(rpcUrl: string): Promise<number> {
  return createPublicClient({ transport: http(rpcUrl, { retryCount: 0, timeout: 5_000 }) }).getChainId();
}

export async function contractHasCode(rpcUrl: string, address: Hex): Promise<boolean> {
  const code = await createPublicClient({ transport: http(rpcUrl) }).getCode({ address });
  return code !== undefined && code !== "0x";
}

function validBlockNumber(value: unknown): value is bigint {
  return typeof value === "bigint" && value >= 0n && Number.isSafeInteger(Number(value));
}

function receiptLogProblem(receipt: TransactionReceipt, txHash: string): "disputed" | "removed" | undefined {
  for (const log of receipt.logs) {
    if (!isHash(log?.transactionHash) || log.transactionHash.toLowerCase() !== txHash.toLowerCase()) {
      return "disputed";
    }
    if (log.removed) return "removed";
    if (!isHash(log.blockHash) || log.blockHash.toLowerCase() !== receipt.blockHash.toLowerCase() ||
      log.blockNumber !== receipt.blockNumber || !Array.isArray(log.topics)) {
      return "disputed";
    }
  }
  return undefined;
}

function gasField(value: bigint, bits: bigint) {
  return typeof value === "bigint" && value >= 0n && value < 2n ** bits ? value : null;
}

function observeReceipt(receipt: TransactionReceipt, txHash: string): Awaited<ReturnType<ChainClient["observe"]>> {
  if (!isHash(receipt.transactionHash) || receipt.transactionHash.toLowerCase() !== txHash.toLowerCase()) {
    throw new Error("inconsistent transaction receipt");
  }
  // A matching transaction with contradictory evidence cannot support a
  // prior inclusion. Do not let a bad log turn that into an RPC outage.
  if (!isHash(receipt.blockHash) || !validBlockNumber(receipt.blockNumber) ||
    (receipt.status !== "success" && receipt.status !== "reverted") ||
    !Array.isArray(receipt.logs)) return { kind: "disputed" };
  const problem = receiptLogProblem(receipt, txHash);
  if (problem) return { kind: problem };
  return {
    kind: "receipt",
    status: receipt.status === "success" ? "success" : "reverted",
    blockNumber: Number(receipt.blockNumber),
    blockHash: receipt.blockHash.toLowerCase(),
    // Preserve delivery evidence if an RPC omits or overflows accounting fields.
    gasUsed: gasField(receipt.gasUsed, 63n),
    effectiveGasPrice: gasField(receipt.effectiveGasPrice, 256n),
    l1Fee: 0n,
    rootSubmissions: rootSubmissionsOf(receipt.logs ?? []),
  };
}

function validateHeader(block: { number: bigint | null; hash: Hex | null; parentHash: Hex }, tag: string) {
  if (block.number === null) throw new InvalidChainHeader(`The node returned no ${tag} block number`);
  const number = Number(block.number);
  if (!Number.isSafeInteger(number) || number < 0) throw new InvalidChainHeader("Invalid block height");
  if (!isHash(block.hash) || !isHash(block.parentHash, number === 0) || block.hash.toLowerCase() === block.parentHash.toLowerCase()) {
    throw new InvalidChainHeader("Invalid finalized header", {
      number,
      hash: isHash(block.hash) ? block.hash.toLowerCase() : null,
      parentHash: isHash(block.parentHash, number === 0) ? block.parentHash.toLowerCase() : null,
    });
  }
  return { number, hash: block.hash.toLowerCase() as Hex, parentHash: block.parentHash.toLowerCase() };
}

/** Reject an unsupported finality provider before reserving any attempts. */
export async function rpcAnswersBlockTag(rpcUrl: string, tag: "safe" | "finalized"): Promise<boolean> {
  const block = await createPublicClient({ transport: http(rpcUrl, { timeout: 5_000, retryCount: 0 }) }).getBlock({ blockTag: tag });
  try {
    validateHeader(block, tag);
    return true;
  } catch (error) {
    if (error instanceof InvalidChainHeader) return false;
    throw error;
  }
}
