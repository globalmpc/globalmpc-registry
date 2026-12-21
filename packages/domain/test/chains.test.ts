import { describe, expect, it } from "vitest";
import {
  CHAIN_ENVIRONMENTS,
  chainEnvironmentOf,
  sameChainEnvironment,
  describeChains,
  isSupportedChainId,
  parseSupportedChainId,
  SUPPORTED_CHAIN_IDS,
} from "../src/chains.js";

describe("supported chains", () => {
  it("accepts BSC mainnet, BSC testnet, and the local chain", () => {
    for (const id of [56, 97, 31337]) expect(isSupportedChainId(id), String(id)).toBe(true);
  });

  it("refuses every other chain, including the BSC and opBNB networks that are not listed", () => {
    for (const id of [5611, 204, 1, 0, -56, 56.5, Number.NaN]) {
      expect(isSupportedChainId(id), String(id)).toBe(false);
    }
    // A string from the environment is not coerced here; callers parse first.
    expect(isSupportedChainId("56")).toBe(false);
  });
});

describe("parsing a configured chain ID", () => {
  it("reads plain decimal digits of a supported chain", () => {
    expect(parseSupportedChainId("56")).toBe(56);
    expect(parseSupportedChainId("97")).toBe(97);
    expect(parseSupportedChainId("31337")).toBe(31337);
  });

  it("refuses unsupported chains and any other spelling of a supported one", () => {
    for (const raw of ["5611", "204", "0", "", " 56 ", "056x", "0x38", "0x61", "5.611e3", "97.0", "-56", "+56"]) {
      expect(parseSupportedChainId(raw), JSON.stringify(raw)).toBeNull();
    }
  });
});

describe("the environment of a chain", () => {
  it("classifies every supported chain explicitly", () => {
    expect(Object.keys(CHAIN_ENVIRONMENTS).map(Number).sort()).toEqual([...SUPPORTED_CHAIN_IDS].sort());
    expect(chainEnvironmentOf(56)).toBe("mainnet");
    expect(chainEnvironmentOf(97)).toBe("testnet");
    expect(chainEnvironmentOf(31337)).toBe("testnet");
  });

  it("gives no environment to a chain outside the list, testnet-looking or not", () => {
    for (const id of [5611, 204, 1, 0]) expect(chainEnvironmentOf(id), String(id)).toBeNull();
  });

  it("lets a batch move only between supported chains of one environment", () => {
    expect(sameChainEnvironment(97, 31337)).toBe(true);
    expect(sameChainEnvironment(31337, 97)).toBe(true);
    expect(sameChainEnvironment(56, 97)).toBe(false);
    expect(sameChainEnvironment(97, 56)).toBe(false);
    // Unknown chains share nothing, not even with each other or themselves.
    expect(sameChainEnvironment(5611, 97)).toBe(false);
    expect(sameChainEnvironment(97, 5611)).toBe(false);
    expect(sameChainEnvironment(5611, 5611)).toBe(false);
    expect(sameChainEnvironment(5611, 204)).toBe(false);
  });
});
