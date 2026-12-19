import { describe, expect, it } from "vitest";
import {
  missingContractCode,
  rpcChainMismatch,
} from "../src/anchor-config.js";
describe("RPC endpoint chain", () => {
  it("passes when the endpoint serves CHAIN_ID", () => {
    expect(rpcChainMismatch(97, 97)).toBeNull();
  });

  it("names both chains on a mismatch", () => {
    expect(rpcChainMismatch(97, 204)).toBe(
      "CRE_CHAIN_RPC_URL serves chain 204, but CRE_CHAIN_ID is 97; refusing to start",
    );
  });
});

describe("contract code at startup", () => {
  it("refuses an address without code and names no URL", () => {
    expect(missingContractCode(97, true)).toBeNull();
    expect(missingContractCode(97, false)).toBe(
      "CRE_RECEIVER_ADDRESS has no contract code on chain 97; refusing to start",
    );
  });
});
