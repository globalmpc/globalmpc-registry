import { describe, expect, it } from "vitest";
import {
  confirmationsOf,
  trackTransaction,
  type Observation,
  type TrackInput,
} from "../src/anchor-state.js";

const BLOCK_A = `0x${"a1".repeat(32)}`;
const BLOCK_B = `0x${"b2".repeat(32)}`;

function track(overrides: Partial<TrackInput> = {}) {
  const base: TrackInput = {
    state: "submitted",
    recordedBlockNumber: null,
    recordedBlockHash: null,
    observation: { kind: "pending" },
    headBlockNumber: 100,
    confirmationDepth: 12,
    finalizedBlockNumber: null,
    elapsedSinceSubmitMs: 0,
    dropTimeoutMs: 10 * 60 * 1000,
  };
  return trackTransaction({ ...base, ...overrides });
}

const receipt = (
  blockNumber: number,
  blockHash: string,
  status: "success" | "reverted" = "success",
): Observation => ({
  kind: "receipt",
  status,
  blockNumber,
  blockHash,
  gasUsed: 100_000n,
  effectiveGasPrice: 1_000_000_000n,
  l1Fee: 0n,
  rootSubmissions: [],
});

describe("confirmations calculation", () => {
  it("is 1 when the block equals head", () => {
    expect(confirmationsOf(100, 100)).toBe(1);
  });

  it("is 0, not negative, when head lags", () => {
    // A node can briefly return a lagging response. Negative confirmations are meaningless.
    expect(confirmationsOf(105, 100)).toBe(0);
  });
});

describe("finality judgment", () => {
  it("is included when in a block but short of the required depth", () => {
    const result = track({ observation: receipt(100, BLOCK_A), headBlockNumber: 105 });
    expect(result.nextState).toBe("included");
    expect(result.confirmations).toBe(6);
  });

  it("is confirmed once the depth is reached", () => {
    const result = track({ observation: receipt(100, BLOCK_A), headBlockNumber: 111 });
    expect(result.nextState).toBe("confirmed");
    expect(result.confirmations).toBe(12);
  });

  it("does not treat included as success", () => {
    // 06 §6.8: block inclusion and finality are different facts. If the distinction collapses, the
    // public proof presents a state that can still disappear (included) as true.
    const result = track({ observation: receipt(100, BLOCK_A), headBlockNumber: 100 });
    expect(result.nextState).not.toBe("confirmed");
  });
});

describe("finality tag", () => {
  const deep = { observation: receipt(100, BLOCK_A), headBlockNumber: 150 };

  it("is not confirmed past the depth while the block is above the finalized head", () => {
    const result = track({ ...deep, finalizedBlockNumber: 99 });
    expect(result).toMatchObject({ nextState: "included", reason: "awaiting_finality", confirmations: 51 });
  });

  it("is confirmed once the block is at or below the finalized head and deep enough", () => {
    expect(track({ ...deep, finalizedBlockNumber: 100 }).nextState).toBe("confirmed");
    expect(track({ ...deep, finalizedBlockNumber: 140 }).nextState).toBe("confirmed");
  });

  it("still needs the depth when the finalized head is already past the block", () => {
    // ANCHOR_CONFIRMATIONS stays a floor: a node whose tag runs ahead does not lower it.
    const result = track({ observation: receipt(100, BLOCK_A), headBlockNumber: 105, finalizedBlockNumber: 105 });
    expect(result).toMatchObject({ nextState: "included", reason: "included" });
  });

  it("uses depth alone when the tag is none", () => {
    expect(track({ ...deep, finalizedBlockNumber: null }).nextState).toBe("confirmed");
  });

  it("returns a confirmed transaction to included if the finalized head falls below its block", () => {
    const result = track({
      ...deep,
      state: "confirmed",
      recordedBlockNumber: 100,
      recordedBlockHash: BLOCK_A,
      finalizedBlockNumber: 90,
    });
    expect(result.nextState).toBe("included");
  });
});

describe("revert", () => {
  it("is reverted and not retried when the contract rejects", () => {
    const result = track({ observation: receipt(100, BLOCK_A, "reverted"), headBlockNumber: 130 });
    expect(result.nextState).toBe("reverted");
    expect(result.reason).toBe("execution_reverted");
  });

  it("reverted does not change on later observations", () => {
    const result = track({
      state: "reverted",
      observation: receipt(100, BLOCK_A),
      headBlockNumber: 200,
    });
    expect(result.nextState).toBe("reverted");
  });
});

describe("reorg", () => {
  it("records a reorg when the same transaction appears in a different block", () => {
    const result = track({
      state: "confirmed",
      recordedBlockNumber: 100,
      recordedBlockHash: BLOCK_A,
      observation: receipt(101, BLOCK_B),
      headBlockNumber: 200,
    });
    expect(result.reorged).toBe(true);
    expect(result.blockHash).toBe(BLOCK_B);
  });

  it("finality is revoked when depth is short after a reorg", () => {
    // Changing only the block while keeping finality leaves a "confirmed" mark with no basis.
    const result = track({
      state: "confirmed",
      recordedBlockNumber: 100,
      recordedBlockHash: BLOCK_A,
      observation: receipt(150, BLOCK_B),
      headBlockNumber: 152,
    });
    expect(result.nextState).toBe("included");
    expect(result.reorged).toBe(true);
  });

  it("revokes finality when a confirmed transaction is back in the mempool", () => {
    // Its block was reorged out and the transaction waits to be mined again. Keeping
    // "confirmed" would show a proof as final while no block holds it.
    const result = track({
      state: "confirmed",
      recordedBlockNumber: 100,
      recordedBlockHash: BLOCK_A,
      observation: { kind: "pending" },
      headBlockNumber: 200,
    });
    expect(result.nextState).toBe("submitted");
    expect(result.reorged).toBe(true);
    expect(result.blockHash).toBeNull();
  });

  it("an included transaction back in the mempool also returns to submitted", () => {
    const result = track({
      state: "included",
      recordedBlockNumber: 100,
      recordedBlockHash: BLOCK_A,
      observation: { kind: "pending" },
      headBlockNumber: 101,
    });
    expect(result.nextState).toBe("submitted");
    expect(result.reorged).toBe(true);
  });

  it("does not auto-recover when a transaction seen as confirmed disappears", () => {
    const result = track({
      state: "confirmed",
      recordedBlockNumber: 100,
      recordedBlockHash: BLOCK_A,
      observation: { kind: "unknown" },
      headBlockNumber: 200,
    });
    expect(result.nextState).toBe("reconciliation_required");
    expect(result.reorged).toBe(true);
  });
});

describe("mempool drop", () => {
  it("not being visible right after submission is not a failure", () => {
    const result = track({
      observation: { kind: "unknown" },
      elapsedSinceSubmitMs: 5_000,
    });
    expect(result.nextState).toBe("submitted");
  });

  it("marks dropped after the timeout", () => {
    const result = track({
      observation: { kind: "unknown" },
      elapsedSinceSubmitMs: 11 * 60 * 1000,
    });
    expect(result.nextState).toBe("dropped");
  });

  it("dropped is not resubmitted automatically", () => {
    // Submitting the same root twice makes the contract reject with BatchAlreadyExists, but gas is
    // still spent. A person decides on resubmission.
    const result = track({
      state: "dropped",
      observation: { kind: "pending" },
    });
    expect(result.nextState).toBe("dropped");
  });
});
