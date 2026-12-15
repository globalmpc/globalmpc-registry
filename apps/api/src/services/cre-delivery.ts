import { createPublicClient, decodeFunctionResult, encodeFunctionData, encodeFunctionResult, http, parseAbi, toHex, type Address, type Hex } from "viem";
import { creReport, type creDelivery } from "@mpc/api-contract";
import type { z } from "zod";
import type { AppConfig } from "../config.js";

const abi = parseAbi([
  "function maxReportTTL() view returns (uint64)",
  "function expectedWorkflowId() view returns (bytes32)",
  "function expectedWorkflowOwner() view returns (address)",
  "function paused() view returns (bool)",
  "function epochActivatedAt() view returns (uint64)",
  "function workflowEpoch() view returns (uint64)",
  "function observationEpoch(bytes32 recordId) view returns (uint64)",
  "function isObservationFresh(bytes32 recordId) view returns (bool)",
  "function getState(bytes32 recordId) view returns ((uint256 chainId, address receiver, bytes32 recordId, uint64 registryVersion, bytes32 contentHash, uint64 observedAt, uint64 validUntil, uint64 sequence, uint8 status))",
]);

type ReceiverState = {
  version: bigint; contentHash: Hex | null; sequence: bigint; status: number; observedAt: bigint;
} | { reason:
  | "RECEIVER_PAUSED" | "TTL_EXCEEDS_RECEIVER_LIMIT" | "RPC_NOT_CONFIGURED" | "RPC_CHAIN_MISMATCH" | "RPC_READ_FAILED"
  | "EMPTY_RETURN_DATA" | "INVALID_RETURN_DATA" | "INVALID_STATE"
  | "STATE_CHAIN_MISMATCH" | "STATE_RECEIVER_MISMATCH" | "STATE_RECORD_MISMATCH"
};

function decodeVersion(data: Hex, chainId: number, receiver: Address, recordId: Hex): ReceiverState {
  if (data === "0x") return { reason: "EMPTY_RETURN_DATA" };
  // getState returns nine static ABI words. Only a completely empty mapping entry can bootstrap.
  if (!/^0x[0-9a-fA-F]{576}$/.test(data)) return { reason: "INVALID_RETURN_DATA" };
  if (/^0x0+$/.test(data)) return { version: 0n, contentHash: null, sequence: 0n, status: 0, observedAt: 0n };
  try {
    const state = decodeFunctionResult({ abi, functionName: "getState", data });
    if (encodeFunctionResult({ abi, functionName: "getState", result: state }).toLowerCase() !== data.toLowerCase()) {
      return { reason: "INVALID_RETURN_DATA" };
    }
    if (state.chainId !== BigInt(chainId)) return { reason: "STATE_CHAIN_MISMATCH" };
    if (state.receiver.toLowerCase() !== receiver.toLowerCase()) return { reason: "STATE_RECEIVER_MISMATCH" };
    if (state.recordId.toLowerCase() !== recordId.toLowerCase()) return { reason: "STATE_RECORD_MISMATCH" };
    // A stored report may be expired. Its original time window and status must still be valid.
    if (state.sequence === 0n || state.registryVersion === 0n || /^0x0+$/.test(state.contentHash)
      || state.status < 1 || state.status > 5 || state.observedAt === 0n
      || state.validUntil <= state.observedAt || state.validUntil - state.observedAt > 86_400n) {
      return { reason: "INVALID_STATE" };
    }
    return { version: state.registryVersion, contentHash: state.contentHash,
      sequence: state.sequence, status: state.status, observedAt: state.observedAt };
  } catch {
    return { reason: "INVALID_RETURN_DATA" };
  }
}

type ReceiverConfig = {
  limit: Hex; active: Hex; observed: Hex; paused: Hex; activated: Hex; workflowId: Hex; owner: Hex;
};
type DecodedState = Extract<ReceiverState, { version: bigint }>;
type Cursor = DecodedState & { epoch: bigint; blockTime: bigint };
type ReceiverResult = (Extract<ReceiverState, { reason: string }> & { blockTime?: bigint; epoch?: bigint; cursor?: Cursor }) | Cursor;

function validBinding(workflowId: Hex, owner: Hex): boolean {
  return /^0x[0-9a-f]{64}$/i.test(workflowId) && /^0x0{24}[0-9a-f]{40}$/i.test(owner)
    && BigInt(workflowId) !== 0n && BigInt(owner) !== 0n;
}

function validEpoch(state: DecodedState, active: bigint, observed: bigint, activated: bigint, blockTime: bigint) {
  if (active === 0n || observed > active || activated === 0n || activated > blockTime) return false;
  if (state.version === 0n) return observed === 0n;
  return state.observedAt <= blockTime && (observed !== active || state.observedAt >= activated);
}

function validateReceiver(state: DecodedState, config: ReceiverConfig, blockTime: bigint, ttl: bigint): ReceiverResult {
  const { limit, active, observed, paused, activated, workflowId, owner } = config;
  if (![limit, active, observed, activated, paused].every(word => /^0x0{48}[0-9a-f]{16}$/i.test(word))
    || !validBinding(workflowId, owner)
    || BigInt(limit) === 0n || BigInt(limit) > 86400n
    || BigInt(paused) > 1n
    || !validEpoch(state, BigInt(active), BigInt(observed), BigInt(activated), blockTime)) return { reason: "INVALID_STATE" };
  // Only expose an epoch after validating the state and workflow binding.
  const epoch = BigInt(active);
  // Only ordering resets at rotation. Version, hash and revocation survive it.
  const sameEpoch = epoch === BigInt(observed);
  const cursor = { ...state, blockTime, epoch, sequence: sameEpoch ? state.sequence : 0n,
    observedAt: sameEpoch ? state.observedAt : BigInt(activated) };
  if (BigInt(paused)) return { reason: "RECEIVER_PAUSED", epoch, cursor };
  if (ttl > BigInt(limit)) return { reason: "TTL_EXCEEDS_RECEIVER_LIMIT", epoch, cursor };
  return cursor;
}

function validBlockHeader(number: Hex, hash: Hex, timestamp: Hex) {
  return /^0x[0-9a-f]+$/i.test(number) && /^0x[0-9a-f]{64}$/i.test(hash)
    && BigInt(hash) !== 0n && /^0x[1-9a-f][0-9a-f]{0,15}$/i.test(timestamp);
}

/** Read before opening an actor transaction. Provider errors may contain credentials. */
export async function receiverVersion(
  config: Pick<AppConfig, "creChainId" | "creChainRpcUrl">, receiver: Address, recordId: Hex, ttl: bigint,
  requestSignal?: AbortSignal,
): Promise<ReceiverResult> {
  if (!config.creChainRpcUrl) return { reason: "RPC_NOT_CONFIGURED" };
  try {
    // Leave four seconds of the workflow HTTP budget for authorization, persistence and transit.
    const rpcTimeout = AbortSignal.timeout(6000);
    const signal = requestSignal ? AbortSignal.any([requestSignal, rpcTimeout]) : rpcTimeout;
    const client = createPublicClient({ transport: http(config.creChainRpcUrl, {
      timeout: 3000, retryCount: 0, fetchOptions: { signal },
    }) });
    const [chain, head] = await Promise.all([client.getChainId(),
      client.request({ method: "eth_getBlockByNumber", params: ["latest", false] })]);
    if (chain !== config.creChainId) return { reason: "RPC_CHAIN_MISMATCH" };
    const block = head?.number;
    if (!block || !head.hash || !validBlockHeader(block, head.hash, head.timestamp)) return { reason: "RPC_READ_FAILED" };
    const blockTime = BigInt(head.timestamp);
    const pinned = { blockHash: head.hash, requireCanonical: true } as const;
    const read = (data: Hex) => client.request({
      method: "eth_call", params: [{ to: receiver, data, gas: toHex(100_000) }, pinned],
    });
    const results = await Promise.all([
      read(encodeFunctionData({ abi, functionName: "getState", args: [recordId] })),
      read(encodeFunctionData({ abi, functionName: "maxReportTTL" })),
      read(encodeFunctionData({ abi, functionName: "workflowEpoch" })),
      read(encodeFunctionData({ abi, functionName: "observationEpoch", args: [recordId] })),
      read(encodeFunctionData({ abi, functionName: "paused" })),
      read(encodeFunctionData({ abi, functionName: "epochActivatedAt" })),
      read(encodeFunctionData({ abi, functionName: "expectedWorkflowId" })),
      read(encodeFunctionData({ abi, functionName: "expectedWorkflowOwner" })),
    ]).catch(() => null);
    // Only a revalidated block can establish expiry, including when a pinned call failed.
    const canonical = await client.request({ method: "eth_getBlockByNumber", params: [block, false] });
    if (canonical?.number !== block || canonical.hash !== head.hash || canonical.timestamp !== head.timestamp) return { reason: "RPC_READ_FAILED" };
    if (!results) return { reason: "RPC_READ_FAILED", blockTime };
    const [raw, limit, active, observed, paused, activated, workflowId, owner] = results;
    const state = decodeVersion(raw, chain, receiver, recordId);
    const result = "reason" in state ? state
      : validateReceiver(state, { limit, active, observed, paused, activated, workflowId, owner }, blockTime, ttl);
    return { ...result, blockTime };
  } catch {
    return { reason: "RPC_READ_FAILED" };
  }
}

/** Read only from the operator-configured RPC; addresses come from authorized stored reports. */
export async function inspectCreDelivery(
  config: Pick<AppConfig, "chainId" | "chainRpcUrl"> & Partial<Pick<AppConfig, "creChainId" | "creChainRpcUrl">>,
  expected: z.infer<typeof creReport>,
): Promise<z.infer<typeof creDelivery>> {
  const chainId = config.creChainId ?? config.chainId;
  const rpcUrl = config.creChainRpcUrl !== undefined ? config.creChainRpcUrl : (chainId === config.chainId ? config.chainRpcUrl : null);
  const unknown = { checkedAt: null, report: null, fresh: null };
  if (!rpcUrl) return { state: "not_configured", ...unknown };
  if (expected.chainId !== String(chainId)) return { state: "unavailable", ...unknown };
  try {
    const client = createPublicClient({ transport: http(rpcUrl, { timeout: 5000, retryCount: 0 }) });
    if (await client.getChainId() !== chainId) return { state: "unavailable", ...unknown };
    const block = await client.getBlock();
    const current = await client.readContract({ address: expected.receiver as Address, abi, functionName: "getState",
      args: [expected.recordId as Hex], blockNumber: block.number });
    const checkedAt = block.timestamp.toString();
    if (current.sequence === 0n) {
      const raw = encodeFunctionResult({ abi, functionName: "getState", result: current });
      if (!/^0x0{576}$/.test(raw)) return { state: "unavailable", ...unknown };
      return { state: "empty", checkedAt, report: null, fresh: false };
    }
    const report = creReport.parse({ ...current, chainId: current.chainId.toString(), receiver: current.receiver.toLowerCase(),
      registryVersion: current.registryVersion.toString(), observedAt: current.observedAt.toString(),
      validUntil: current.validUntil.toString(), sequence: current.sequence.toString() });
    const matched = (Object.keys(expected) as (keyof typeof expected)[]).every(key => expected[key] === report[key]);
    let fresh: boolean | null = false;
    if (BigInt(report.observedAt) > block.timestamp) return { state: "unavailable", ...unknown };
    if (BigInt(report.validUntil) > block.timestamp) {
      try {
        fresh = await client.readContract({
          address: expected.receiver as Address, abi, functionName: "isObservationFresh",
          args: [expected.recordId as Hex], blockNumber: block.number,
        });
      } catch {
        // Historical receivers lack this read. Provider failures also leave freshness unknown.
        fresh = null;
      }
    }
    return { state: matched ? "matched" : "different", checkedAt, report, fresh };
  } catch {
    // RPC URLs and provider errors can carry credentials. Unavailable never means not delivered.
    return { state: "unavailable", ...unknown };
  }
}
