/**
 * Anchor transaction state transitions — spec 06 §6.8, 08 §8.9.
 *
 * Computes only "observed facts → next state", with no IO. Mixing in RPC or DB makes hard-to-
 * reproduce cases such as reorgs untestable.
 *
 * Three core rules.
 *
 * 1. **`included` is not success.** Being in a block differs from being confirmed. Only after
 *    the confirmation depth is met does it become `confirmed`, and only then is the public
 *    proof included=true.
 * 2. **Transitions can go backward.** A reorg reverses confirmation. A forward-only state machine
 *    would leave a vanished block recorded as confirmed.
 * 3. **A revert is not retried.** What the contract rejected stays rejected on resend. It is
 *    distinct from trigger failures.
 */

/** An RPC response was received but cannot serve as a valid chain header. */
export class InvalidChainHeader extends Error {
  constructor(message: string, readonly partial?: {
    number: number; hash: string | null; parentHash: string | null;
  }) {
    super(message);
  }
}

export type TransactionState =
  | "created"
  | "submitted"
  | "included"
  | "confirmed"
  | "reverted"
  | "dropped"
  | "failed"
  | "reconciliation_required";

/** A fact observed on chain. Distinguishes "absent" from "failed". */
export type Observation =
  | { readonly kind: "pending" }
  /** A receipt exists. status decides success or failure. */
  | {
      readonly kind: "receipt";
      readonly status: "success" | "reverted";
      readonly blockNumber: number;
      readonly blockHash: string;
      /**
       * Gas actually burned and the gas price paid.
       *
       * A `reverted` receipt still burns gas, so both are taken regardless of status.
       */
      readonly gasUsed: bigint | null;
      readonly effectiveGasPrice: bigint | null;
      /**
       * Additional receipt fees in wei, zero for BSC.
       */
      readonly l1Fee: bigint;
      /**
       * `RootSubmitted` logs in this transaction with the address that emitted each, lowercase.
       *
       * Require the event from the recorded Receiver even when the outer transaction succeeds.
       */
      readonly rootSubmissions: readonly {
        readonly contract: string;
        readonly batchId: string;
        readonly root: string;
        readonly manifestHash: string;
        readonly recordCount: number;
        readonly schemaVersion: string;
      }[];
    }
  /** Submitted, but the node does not know the transaction — it may have left the mempool. */
  | { readonly kind: "unknown" };

export interface TrackInput {
  readonly state: TransactionState;
  readonly recordedBlockNumber: number | null;
  readonly recordedBlockHash: string | null;
  readonly observation: Observation;
  readonly headBlockNumber: number;
  readonly confirmationDepth: number;
  /**
   * The block the RPC reports for `ANCHOR_FINALITY_TAG` (`safe` or `finalized`); null when the
   * tag is `none`. A receipt's block must be at or below it, as well as `confirmationDepth` deep.
   */
  readonly finalizedBlockNumber: number | null;
  /** Time since submission (ms). Used to decide a mempool drop. */
  readonly elapsedSinceSubmitMs: number;
  readonly dropTimeoutMs: number;
}

export interface TrackResult {
  readonly nextState: TransactionState;
  readonly confirmations: number;
  readonly blockNumber: number | null;
  readonly blockHash: string | null;
  /** Signals possible displacement. The worker verifies the original height before recording a reorg. */
  readonly reorged: boolean;
  readonly reason: string;
}

export function confirmationsOf(blockNumber: number, headBlockNumber: number): number {
  // The containing block counts as 1 confirmation. head == blockNumber gives 1.
  return Math.max(0, headBlockNumber - blockNumber + 1);
}

/**
 * Computes the next state from an observation.
 *
 * Transactions already in a terminal state (except `confirmed`) are left alone. `confirmed` can
 * be overturned by a reorg, so it stays under observation.
 */
export function trackTransaction(input: TrackInput): TrackResult {
  const keep = (reason: string): TrackResult => ({
    nextState: input.state,
    confirmations: 0,
    blockNumber: input.recordedBlockNumber,
    blockHash: input.recordedBlockHash,
    reorged: false,
    reason,
  });

  if (
    input.state === "reverted" ||
    input.state === "dropped" ||
    input.state === "failed"
  ) {
    return keep("terminal");
  }

  if (input.observation.kind === "receipt") {
    return trackReceipt(input, input.observation);
  }

  if (input.observation.kind === "unknown") {
    // What was seen as confirmed is gone. Reconciliation is required; no automatic rollback.
    if (input.state === "confirmed" || input.state === "included") {
      return {
        nextState: "reconciliation_required",
        confirmations: 0,
        blockNumber: null,
        blockHash: null,
        reorged: true,
        reason: "observed_block_disappeared",
      };
    }

    if (input.elapsedSinceSubmitMs >= input.dropTimeoutMs) {
      // Treat it as dropped from the mempool. A human decides on resubmission — automatic
      // resubmission risks anchoring the same root twice.
      return {
        nextState: "dropped",
        confirmations: 0,
        blockNumber: null,
        blockHash: null,
        reorged: false,
        reason: "not_found_after_timeout",
      };
    }

    return keep("not_found_yet");
  }

  // pending: the node knows the transaction but no block holds it.
  if (input.state === "confirmed" || input.state === "included") {
    // Withdraw confirmation while the transaction is pending. Missing receipts alone
    // cannot establish whether the original block was displaced.
    return {
      nextState: "submitted",
      confirmations: 0,
      blockNumber: null,
      blockHash: null,
      reorged: true,
      reason: "returned_to_mempool",
    };
  }

  return keep("pending");
}

function trackReceipt(input: TrackInput, observation: Extract<Observation, { kind: "receipt" }>): TrackResult {
  const { status, blockNumber, blockHash } = observation;

  if (status === "reverted") {
    // The contract rejected it. Resending the same payload gives the same result.
    return {
      nextState: "reverted",
      confirmations: 0,
      blockNumber,
      blockHash,
      reorged: false,
      reason: "execution_reverted",
    };
  }

  // If the same transaction shows up in a different block, the previously seen block is gone.
  const reorged =
    input.recordedBlockHash !== null && input.recordedBlockHash !== blockHash;

  const confirmations = confirmationsOf(blockNumber, input.headBlockNumber);
  const deepEnough = confirmations >= input.confirmationDepth;
  // Depth alone is a block count, and block counts differ in time: block intervals vary by network.
  // The node's safe or finalized head is the chain's own statement that the block stays.
  const final = input.finalizedBlockNumber === null || blockNumber <= input.finalizedBlockNumber;
  const confirmed = deepEnough && final;

  return {
    // Recompute the state even on re-confirmation after a reorg. Below the confirmation depth
    // or above the finalized head it returns to included — never keep confirmed while only
    // swapping the block.
    nextState: confirmed ? "confirmed" : "included",
    confirmations,
    blockNumber,
    blockHash,
    reorged,
    reason: reorged
      ? "reorg_reobserved"
      : confirmed
        ? "confirmed"
        : deepEnough
          ? "awaiting_finality"
          : "included",
  };
}
