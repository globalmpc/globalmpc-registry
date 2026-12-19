import { expect, it, vi } from "vitest";
import { createGovernanceChain } from "../src/governance-chain.js";
import type { AppConfig } from "../src/config.js";

const rpc = vi.hoisted(() => ({ getChainId: vi.fn(), getBlock: vi.fn(), getBlockNumber: vi.fn(), readContract: vi.fn() }));
vi.mock("viem", () => ({ createPublicClient: () => rpc, http: vi.fn() }));

it("checks governance chain identity again after a working snapshot", async () => {
  const tokenAddress = "0x" + "ab".repeat(20);
  const chain = createGovernanceChain({
    chainId: 56, chainRpcUrl: "https://rpc.example", governanceTokenAddress: tokenAddress,
  } as AppConfig)!;
  rpc.getChainId.mockResolvedValueOnce(56).mockResolvedValue(97);
  rpc.getBlockNumber.mockResolvedValue(100n);
  expect(await chain.headBlockNumber()).toBe(100);
  const input = { tokenAddress, walletAddress: tokenAddress, blockNumber: 90 };
  await expect(chain.readTotalSupply(input)).rejects.toThrow("chain mismatch");
  await expect(chain.readBalance(input)).rejects.toThrow("chain mismatch");
  await expect(chain.finalizedBlockNumber()).rejects.toThrow("chain mismatch");
  await expect(chain.headBlockNumber()).rejects.toThrow("chain mismatch");
  expect(rpc.readContract).not.toHaveBeenCalled();
  expect(rpc.getBlockNumber).toHaveBeenCalledOnce();
});

it("requires a usable finalized header from the configured governance chain", async () => {
  const chain = createGovernanceChain({
    chainId: 56, chainRpcUrl: "https://rpc.example", governanceTokenAddress: "0x" + "ab".repeat(20),
  } as AppConfig)!;
  rpc.getChainId.mockResolvedValue(56);
  rpc.getBlock.mockResolvedValueOnce({ number: 980n, hash: "0x" + "cd".repeat(32) })
    .mockResolvedValueOnce({ number: 980n, hash: "0x" + "00".repeat(32) });
  await expect(chain.finalizedBlockNumber()).resolves.toBe(980);
  expect(rpc.getBlock).toHaveBeenCalledWith({ blockTag: "finalized" });
  await expect(chain.finalizedBlockNumber()).rejects.toThrow("Invalid finalized block");
});
