import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { assertNotDevKey, resolveSecret } from "@mpc/config";
import {
  BSC_MAINNET_CHAIN_ID,
  sameChainEnvironment,
} from "@mpc/domain";
import type { CreTriggerConfig } from "./cre-trigger.js";
import type { SubmitterConfig } from "./anchor-submitter.js";
export interface AnchorEnv {
  readonly DATABASE_URL?: string;
  readonly CRE_WORKFLOW_BINDING?: string;
  readonly CRE_RECEIVER_ADDRESS?: string;
  readonly CRE_TRIGGER_SIGNER_PRIVATE_KEY?: string;
  readonly CRE_CHAIN_ID?: string;
  readonly CRE_CHAIN_RPC_URL?: string;
  readonly CRE_GATEWAY_URL?: string;
  readonly CHAIN_ID?: string;
}

export interface AnchorConfig extends SubmitterConfig {
  readonly databaseUrl: string;
  readonly rpcUrl: string;
  readonly workflowBinding: string | undefined;
  readonly creTrigger: Omit<CreTriggerConfig, "workflowId" | "workflowEpoch">;
  readonly pollIntervalMs: number;
  /** Blocks searched back for a `RootSubmitted` log. */
  readonly logLookbackBlocks: number;
}

function required(env: AnchorEnv, key: keyof AnchorEnv): string {
  const value = env[key];
  if (!value) throw new Error(`${key} is required`);
  return value;
}

/** Resolves a secret reference to its value. Failure messages never include the value. */
function requiredSecret(env: AnchorEnv, key: keyof AnchorEnv): string {
  return resolveSecret(key, env[key], undefined, env as NodeJS.ProcessEnv);
}

function creGatewayUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("CRE_GATEWAY_URL must be an HTTPS Chainlink CRE gateway origin");
  }
  if (url.protocol !== "https:" || !url.hostname.endsWith(".cre.chain.link")
    || url.username || url.password || url.port || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("CRE_GATEWAY_URL must be an HTTPS Chainlink CRE gateway origin");
  }
  return url;
}

export function checkWorkflowBinding(expected: string | undefined, live: Pick<CreTriggerConfig, "workflowId" | "workflowEpoch">): void {
  if (expected && expected !== `0x${live.workflowId}:${live.workflowEpoch}`) {
    throw new Error("Receiver differs from deployed CRE workflow binding");
  }
}

function deliveryEndpoint(env: AnchorEnv, chainId: number) {
  const rpcUrl = requiredSecret(env, "CRE_CHAIN_RPC_URL");
  if (chainId === BSC_MAINNET_CHAIN_ID && (!/^https:\/\//i.test(rpcUrl) || !URL.canParse(rpcUrl))) {
    throw new Error("CRE_CHAIN_RPC_URL must be an HTTPS URL on BSC mainnet");
  }
  if (!/^https?:\/\//i.test(rpcUrl) || !URL.canParse(rpcUrl)) {
    throw new Error("CRE_CHAIN_RPC_URL must be a valid HTTP or HTTPS URL");
  }
  const workflowBinding = env.CRE_WORKFLOW_BINDING?.toLowerCase() || undefined;
  if (chainId === BSC_MAINNET_CHAIN_ID || workflowBinding) {
    const match = /^0x(?!0{64}:)[0-9a-f]{64}:([1-9][0-9]{0,19})$/.exec(workflowBinding ?? "");
    if (!match || BigInt(match[1]!) >= 1n << 64n) throw new Error("Invalid or missing CRE_WORKFLOW_BINDING");
  }
  return { rpcUrl, workflowBinding };
}

export function loadCreAnchorConfig(env: AnchorEnv): AnchorConfig {
  const receiver = required(env, "CRE_RECEIVER_ADDRESS").toLowerCase();
  const privateKey = requiredSecret(env, "CRE_TRIGGER_SIGNER_PRIVATE_KEY") as Hex;
  const chainId = Number(env.CRE_CHAIN_ID);
  // Existing standalone testnet workers may omit CHAIN_ID. Mainnet requires both selectors.
  const registry = env.CHAIN_ID ?? (chainId === 97 ? "97" : "");
  if ((env.CRE_CHAIN_ID !== "56" && env.CRE_CHAIN_ID !== "97") || !/^[0-9]+$/.test(registry)
    || !sameChainEnvironment(chainId, Number(registry)) || !/^0x[0-9a-f]{40}$/.test(receiver) || /^0x0+$/.test(receiver)) {
    throw new Error("Invalid BSC CRE batch configuration");
  }
  let signer: string;
  try {
    signer = privateKeyToAccount(privateKey).address;
  } catch {
    throw new Error("CRE_TRIGGER_SIGNER_PRIVATE_KEY is not a valid secp256k1 key");
  }
  assertNotDevKey("CRE_TRIGGER_SIGNER_PRIVATE_KEY", signer, chainId);
  const { rpcUrl, workflowBinding } = deliveryEndpoint(env, chainId);
  return {
    workflowBinding,
    databaseUrl: requiredSecret(env, "DATABASE_URL"),
    rpcUrl,
    chainId,
    contractAddress: receiver,
    creTrigger: { gateway: creGatewayUrl(env.CRE_GATEWAY_URL || "https://01.gateway.zone-a.cre.chain.link"), chainId, receiver, privateKey },
    confirmationDepth: 12,
    finalityTag: "finalized",
    logLookbackBlocks: 192_000,
    maxAttempts: 3,
    dropTimeoutMs: 60_000,
    pollIntervalMs: 2000,
    reorgWatchMs: 30 * 60 * 1000,
    recheckIntervalMs: 15_000,
    chainSearchRetryMs: 60_000,
    chainSearchGiveUpMs: 60 * 60 * 1000,
  };
}
export function rpcChainMismatch(expected: number, reported: number): string | null {
  return reported === expected
    ? null
    : `CRE_CHAIN_RPC_URL serves chain ${reported}, but CRE_CHAIN_ID is ${expected}; refusing to start`;
}
export function missingContractCode(chainId: number, hasCode: boolean): string | null {
  return hasCode
    ? null
    : `CRE_RECEIVER_ADDRESS has no contract code on chain ${chainId}; refusing to start`;
}
export function unansweredFinalityTag(
  chainId: number,
  tag: string,
  answer: boolean | "unreadable",
): string | null {
  if (answer === true) return null;
  return answer === "unreadable"
    ? `CRE_CHAIN_RPC_URL could not be asked for the "${tag}" block tag on chain ${chainId}; refusing to start`
    : `CRE_CHAIN_RPC_URL does not answer the "${tag}" block tag on chain ${chainId}; refusing to start`;
}
