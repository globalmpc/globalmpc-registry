/**
 * Browser wallet (EIP-1193) integration.
 *
 * A wallet is a **signing key, never a way to sign in** (WP7). It is asked for at the moment
 * something is signed (EIP-712) or bound to an account. Users never give us their keys — the
 * wallet extension signs and we receive only the result.
 */

import type { SupportedChainId } from "@mpc/domain";
import { getTypesForEIP712Domain } from "viem";

/** Defines only the parts of an EIP-1193 provider that we use. */
export interface Eip1193Provider {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
  on?(event: string, handler: (...args: unknown[]) => void): void;
  removeListener?(event: string, handler: (...args: unknown[]) => void): void;
}

declare global {
  interface Window {
    ethereum?: Eip1193Provider;
  }
}

/**
 * One installed wallet — EIP-6963.
 *
 * `window.ethereum` has a single slot, so with two or more extensions installed **whichever claims it
 * first wins.** Even when the user tries to log in with MetaMask, another wallet responds, and when that
 * wallet rejects, the cause never appears on screen. EIP-6963 has each wallet announce itself
 * so the user can choose.
 */
export interface DiscoveredWallet {
  /** The wallet's reverse-DNS identifier. Two wallets can share a name, so choose by this. */
  readonly id: string;
  readonly name: string;
  /** data URI. May be absent. */
  readonly icon: string | null;
  readonly provider: Eip1193Provider;
}

interface Eip6963ProviderDetail {
  info: { uuid: string; name: string; icon: string; rdns: string };
  provider: Eip1193Provider;
}

/** The wallet the user chose. Falls back to `window.ethereum` before a choice is made. */
let selectedProvider: Eip1193Provider | null = null;

/**
 * Subscribe to announcements.
 *
 * Wallets announce themselves after receiving a request. Without subscribe → request ordering,
 * announcements already sent are missed. Announcements can arrive more than once, so dedupe by id.
 */
export function subscribeWallets(onChange: (wallets: DiscoveredWallet[]) => void): () => void {
  if (typeof window === "undefined") return () => undefined;

  const found = new Map<string, DiscoveredWallet>();

  const handler = (event: Event) => {
    const detail = (event as CustomEvent<Eip6963ProviderDetail>).detail;
    if (!detail?.info?.rdns || !detail.provider) return;
    found.set(detail.info.rdns, {
      id: detail.info.rdns,
      name: detail.info.name,
      icon: detail.info.icon || null,
      provider: detail.provider,
    });
    onChange([...found.values()]);
  };

  window.addEventListener("eip6963:announceProvider", handler);
  window.dispatchEvent(new Event("eip6963:requestProvider"));

  return () => window.removeEventListener("eip6963:announceProvider", handler);
}

export function selectWallet(wallet: DiscoveredWallet | null): void {
  selectedProvider = wallet?.provider ?? null;
}

export function getInjectedProvider(): Eip1193Provider | null {
  if (typeof window === "undefined") return null;
  return selectedProvider ?? window.ethereum ?? null;
}

export function hasInjectedWallet(): boolean {
  return getInjectedProvider() !== null;
}

export class WalletError extends Error {
  constructor(
    message: string,
    /** Whether the user rejected it directly. A choice, not an error. */
    readonly rejectedByUser: boolean,
    /**
     * The original code from the wallet. Losing it when wrapping leaves "no code" in the connection log,
     * and which wallet stopped on what cannot be reproduced (surfaced in E2E on 2026-09-11).
     */
    readonly code?: number,
  ) {
    super(message);
    this.name = "WalletError";
  }
}

/** EIP-1193 user rejection code. Showing it as an error makes a choice look like a failure. */
const USER_REJECTED = 4001;

/** JSON-RPC internal error. MetaMask mobile wraps the real code inside it. */
const INTERNAL_ERROR = -32603;

/**
 * Extract the code from a wallet error.
 *
 * **Each wallet puts the code in a different place.** Desktop MetaMask puts 4902 (unknown chain)
 * in the top-level `code`, but MetaMask mobile sets the top level to `-32603` and puts the real
 * code in `data.originalError.code` (metamask-mobile #3312). Reading only the top level leaves
 * mobile users stuck at "switch failed" with no offer to add the chain.
 */
export function rpcErrorCode(caught: unknown): number | undefined {
  const error = caught as { code?: unknown; data?: { originalError?: { code?: unknown } } } | null;
  const top = typeof error?.code === "number" ? error.code : undefined;
  const nested =
    typeof error?.data?.originalError?.code === "number" ? error.data.originalError.code : undefined;
  if (top !== undefined && top !== INTERNAL_ERROR) return top;
  return nested ?? top;
}

function toWalletError(caught: unknown, fallback: string): WalletError {
  const code = rpcErrorCode(caught);
  if (code === USER_REJECTED) {
    return new WalletError("The wallet rejected the request", true, code);
  }
  const message = caught instanceof Error ? caught.message : String(caught);
  return new WalletError(`${fallback}: ${message}`, false, code);
}

/**
 * Request account connection.
 *
 * A wallet reveals the address only after the user approves. There is no way to get the address
 * without approval, and there should not be.
 */
export async function connectWallet(): Promise<string> {
  const provider = getInjectedProvider();
  if (!provider) throw new WalletError("No browser wallet is available", false);

  try {
    const accounts = (await provider.request({ method: "eth_requestAccounts" })) as string[];
    const address = accounts[0];
    if (!address) throw new WalletError("The wallet returned no account", false);
    return address.toLowerCase();
  } catch (caught) {
    if (caught instanceof WalletError) throw caught;
    throw toWalletError(caught, "Could not connect the wallet");
  }
}

/**
 * Check the chain.
 *
 * The server accepts signatures only for specific chainIds. Signing with a wallet on another chain
 * fails verification, and that failure looks like "wrong signature", making the cause hard to find.
 * Check up front and say what differs.
 */
export async function currentChainId(provider = getInjectedProvider()): Promise<number> {
  if (!provider) throw new WalletError("No browser wallet is available", false);

  const hex = (await provider.request({ method: "eth_chainId" })) as string;
  return Number.parseInt(hex, 16);
}

interface ChainParams {
  chainName: string;
  nativeCurrency: { name: string; symbol: string; decimals: number };
  rpcUrls: string[];
  blockExplorerUrls: string[];
}

/**
 * Values used to offer adding the chain when the wallet does not know it.
 *
 * The server accepts only the chains in `@mpc/domain` (`SUPPORTED_CHAIN_IDS`). `satisfies` keeps
 * this table to exactly that set: a missing chain would leave its users unable to add it, and an
 * extra one would move the wallet to a chain that cannot be used.
 */
const CHAIN_PARAMS: Readonly<Partial<Record<number, ChainParams>>> = {
  56: {
    chainName: "BNB Smart Chain",
    nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 },
    rpcUrls: ["https://bsc-rpc.publicnode.com"],
    blockExplorerUrls: ["https://bscscan.com"],
  },
  97: {
    chainName: "BSC Testnet",
    nativeCurrency: { name: "tBNB", symbol: "tBNB", decimals: 18 },
    rpcUrls: ["https://bsc-testnet-dataseed.bnbchain.org"],
    blockExplorerUrls: ["https://testnet.bscscan.com"],
  },
  31337: {
    chainName: "Local chain",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: ["http://127.0.0.1:8545"],
    blockExplorerUrls: [],
  },
} satisfies Record<SupportedChainId, ChainParams>;

export function chainDisplayName(chainId: number): string {
  return CHAIN_PARAMS[chainId]?.chainName ?? `chain ${chainId}`;
}

/**
 * Block explorer URL for a transaction hash.
 *
 * Visitors must be able to check a public record's tx hash on the chain's explorer themselves —
 * BscScan for BSC mainnet (56), BscScan for BSC Testnet (97). The local chain has no
 * explorer, so it, an unknown chain, or a value that is not hash-shaped gets no link — plain text
 * is better than sending them to a page that does not exist.
 */
export function blockExplorerTxUrl(chainId: number, hash: string): string | null {
  const base = CHAIN_PARAMS[chainId]?.blockExplorerUrls[0];
  return base && /^0x[0-9a-fA-F]{64}$/.test(hash) ? `${base}/tx/${hash}` : null;
}

/**
 * Block explorer URL for a contract address — the anchor contract a proof names.
 *
 * Same rule as `blockExplorerTxUrl`: no explorer (local chain), an unknown chain, or a value that
 * is not address-shaped gets no link.
 */
export function blockExplorerAddressUrl(chainId: number, address: string): string | null {
  const base = CHAIN_PARAMS[chainId]?.blockExplorerUrls[0];
  return base && /^0x[0-9a-fA-F]{40}$/.test(address) ? `${base}/address/${address}` : null;
}

/**
 * Switch chains — add the chain if missing.
 *
 * **Tries adding without waiting for 4902.** Wallets respond differently when they
 * do not know the chain: desktop MetaMask returns 4902; MetaMask
 * mobile returns 4902 wrapped in `-32603`, or no code at all (#3312, #12502). Trying to match codes
 * just stalls on yet another wallet. Stop only when the user rejects; otherwise offer to add
 * the chain — if it already exists, the wallet only switches.
 *
 * Some wallets do not switch after adding, so check once more.
 */
export async function switchChain(chainId: number, provider = getInjectedProvider()): Promise<void> {
  if (!provider) throw new WalletError("No browser wallet is available", false);

  const hex = `0x${chainId.toString(16)}`;
  const switchTo = () =>
    provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: hex }] });

  try {
    await switchTo();
    return;
  } catch (caught) {
    const params = CHAIN_PARAMS[chainId];
    // A rejection is a choice. Following it with an add prompt would ignore the rejection.
    if (rpcErrorCode(caught) === USER_REJECTED || !params) {
      throw toWalletError(caught, "Could not switch chain");
    }

    try {
      await provider.request({
        method: "wallet_addEthereumChain",
        params: [{ chainId: hex, ...params }],
      });
    } catch (addFailed) {
      throw toWalletError(addFailed, `Could not add ${params.chainName} to the wallet`);
    }
  }

  if ((await currentChainId(provider)) !== chainId) {
    try {
      await switchTo();
    } catch (again) {
      throw toWalletError(again, "Could not switch chain");
    }
  }
}

/**
 * Align the wallet to that chain. Does nothing if it already matches.
 *
 * Returns the result — the connection log (`session.tsx`) records whether a switch happened.
 */
export async function ensureChain(
  chainId: number,
  provider = getInjectedProvider(),
): Promise<{ readonly before: number; readonly switched: boolean }> {
  const before = await currentChainId(provider);
  if (before === chainId) return { before, switched: false };
  await switchChain(chainId, provider);
  return { before, switched: true };
}

/**
 * EIP-712 typed data signature.
 *
 * Keep the server’s domain and message intact. Wallet RPC expects the domain type
 * declaration explicitly, even when the server’s verifier infers it from the domain.
 */
export async function signTypedDataWithWallet(
  typedData: {
    domain: Record<string, unknown>;
    types: Record<string, readonly { name: string; type: string }[]>;
    primaryType: string;
    message: Record<string, unknown>;
  },
  address: string,
  provider = getInjectedProvider(),
): Promise<string> {
  if (!provider) throw new WalletError("No browser wallet is available", false);

  try {
    const { domain, types } = typedData;
    const walletData = {
      ...typedData,
      types: { EIP712Domain: getTypesForEIP712Domain({ domain }), ...types },
    };
    return (await provider.request({
      method: "eth_signTypedData_v4",
      params: [address, JSON.stringify(walletData)],
    })) as string;
  } catch (caught) {
    throw toWalletError(caught, "Could not sign");
  }
}
