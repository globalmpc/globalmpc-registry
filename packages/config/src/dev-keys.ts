import addresses from "./dev-addresses.json" with { type: "json" };

/**
 * Public development keys.
 *
 * Two kinds, both public because they are written down where anyone can read them:
 *
 * - anvil and hardhat derive their default accounts from the public mnemonic
 *   "test test test test test test test test test test test junk". Every local node prints
 *   their private keys, and countless guides copy them.
 * - Fixture keys committed to this repository (`config/local-secrets/`, Compose defaults). A
 *   committed key is public the moment it is pushed.
 *
 * On any shared chain the funds and roles such a key holds belong to whoever uses it first — on
 * a testnet, someone could anchor garbage roots or log in as a service identity.
 *
 * Compared by address, not by key: the list stays public data, and a key given with different
 * casing or through a secret reference still matches. `apps/anchor-worker/test/dev-keys.test.ts`
 * derives both lists from their sources, so a new committed fixture missing here fails it.
 */

/** The local chain (anvil), the only one where these keys are expected. */
const DEV_KEY_CHAIN_ID = 31337;

/**
 * Accounts 0–19 of the anvil/hardhat mnemonic, lowercase: hardhat's default 20 (anvil prints the
 * first 10). Any index is derivable, so this is the set the tools hand out, not every address the
 * mnemonic can make; a key chosen from it by hand at a higher index is outside any list.
 */
export const ANVIL_DEV_ADDRESSES: readonly string[] = addresses.ANVIL_DEV_ADDRESSES;

/**
 * Addresses of committed fixture keys that are not anvil accounts, lowercase.
 *
 * - `config/local-secrets/scan_service_key`, the scan worker's former wallet key (it now uses a
 *   service token); still public, so still refused as a login identity.
 * - Repeated-byte 0x11, 0x22, 0xaa, 0xab and 0xcd test keys, including retired CDK fixtures.
 * - The 0xA11CE deployment-test signing fixture.
 */
export const COMMITTED_FIXTURE_ADDRESSES: readonly string[] = addresses.COMMITTED_FIXTURE_ADDRESSES;

export const PUBLIC_DEV_ADDRESSES: readonly string[] = [
  ...ANVIL_DEV_ADDRESSES,
  ...COMMITTED_FIXTURE_ADDRESSES,
];

export function isPublicDevAddress(address: string): boolean {
  return PUBLIC_DEV_ADDRESSES.includes(address.toLowerCase());
}

/**
 * Refuses a public development key anywhere but the local chain.
 *
 * `name` is the variable the key came from. The message names it and the chain, never the key.
 */
export function assertNotDevKey(name: string, address: string, chainId: number): void {
  if (chainId !== DEV_KEY_CHAIN_ID && isPublicDevAddress(address)) {
    throw new Error(
      `${name} is a public development key (anvil/hardhat or a committed fixture), accepted only on chain ${DEV_KEY_CHAIN_ID}; ` +
        `generate a fresh key for chain ${chainId}`,
    );
  }
}
