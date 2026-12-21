import { createCreTrigger } from "./cre-trigger.js";
import postgres from "postgres";
import {
  checkWorkflowBinding,
  loadCreAnchorConfig,
  missingContractCode,
  rpcChainMismatch,
  unansweredFinalityTag,
} from "./anchor-config.js";
import { createHeartbeat } from "@mpc/db";
import {
  chainBacklog,
  extendReorgWatch,
  otherChainsInFlight,
  shouldBackOff,
  stepCreOnce,
} from "./anchor-submitter.js";
import {
  readCreReceiverBinding,
  contractHasCode,
  createViemChainClient,
  rpcAnswersBlockTag,
  rpcChainId,
} from "./viem-chain-client.js";
import { createRedactor } from "./redact-urls.js";

/**
 * Anchor submission loop.
 *
 * Advances one transaction at a time. Batching them lets one RPC failure roll back the progress
 * of the rest.
 *
 * This process works **across every project**, so it connects as the `mpc_worker` role (0012).
 * Connecting as superuser grants more privilege than needed.
 */

function emit(record: Record<string, unknown>): void {
  console.log(JSON.stringify(record));
}

function loadConfig(): ReturnType<typeof loadCreAnchorConfig> {
  try {
    return loadCreAnchorConfig(process.env);
  } catch (error) {
    process.stderr.write(`${String(error instanceof Error ? error.message : error)}\n`);
    process.exit(1);
  }
}
const loaded = loadConfig();
const redact = createRedactor([loaded.rpcUrl]);
const config = { ...loaded, redact };

// Before opening anything, confirm the endpoint serves CHAIN_ID. An unreachable endpoint also stops
// here; the restart policy retries, which is clearer than a loop failing every step. viem quotes
// the URL in its errors, so it is masked like every other RPC error.
try {
  const mismatch = rpcChainMismatch(config.chainId, await rpcChainId(config.rpcUrl));
  if (mismatch) throw new Error(mismatch);
  // Then that the contract is there. A send to an address without code succeeds and stores
  // nothing, so a wrong address would otherwise surface only as batches never verifying.
  const missing = missingContractCode(
    config.chainId,
    await contractHasCode(config.rpcUrl, config.contractAddress as `0x${string}`),
  );
  if (missing) throw new Error(missing);
  // Then that it answers the finality tag. Without it nothing is ever confirmed. A failed read
  // refuses too, with its own message; the restart policy retries.
  {
    const unanswered = unansweredFinalityTag(
      config.chainId,
      config.finalityTag,
      await rpcAnswersBlockTag(config.rpcUrl, config.finalityTag).catch(() => "unreadable" as const),
    );
    if (unanswered) throw new Error(unanswered);
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${redact(message)}\n`);
  process.exit(1);
}

// No prepared statements. The worker is long-lived; if a migration runs meanwhile, the cached
// plan's result shape drifts and the loop dies. Anchor submission is nowhere near thousands per
// second, so the outage risk outweighs the gain from prepared plans.
const sql = postgres(config.databaseUrl, { onnotice: () => {}, prepare: false });

const chain = createViemChainClient({
  rpcUrl: config.rpcUrl,
  chainId: config.chainId,
  contractAddress: config.contractAddress as `0x${string}`,
  logLookbackBlocks: config.logLookbackBlocks,
});
let running = true;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    running = false;
  });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

emit({
  level: "info",
  msg: "anchor.worker.started",
  chainId: config.chainId,
  contractAddress: config.contractAddress,
  confirmationDepth: config.confirmationDepth,
  finalityTag: config.finalityTag,
  submissionMode: "cre",
});

// Once a minute at most: passes come back to back when busy, and the count changes slowly.
const OTHER_CHAIN_WARNING_INTERVAL_MS = 60_000;
let lastOtherChainWarning = Number.NEGATIVE_INFINITY;

/**
 * Warn even when the queue is busy, since this worker cannot watch other chains.
 */
async function warnOtherChainsInFlight(chainId: number, reorgWatchMs: number): Promise<void> {
  if (Date.now() - lastOtherChainWarning < OTHER_CHAIN_WARNING_INTERVAL_MS) return;
  lastOtherChainWarning = Date.now();
  try {
    const chains = await otherChainsInFlight(sql, chainId, reorgWatchMs);
    if (chains.length > 0) {
      emit({
        level: "warn",
        msg: "anchor.other_chain_in_flight",
        // Run a worker with that CHAIN_ID until both counts reach zero; this one never picks them.
        chains,
      });
    }
  } catch (error) {
    // Observability only: a failed count must not stop or slow the pass that asked for it. Its own
    // message, so an alert on failed passes does not fire for a pass that went on.
    emit({ level: "error", msg: "anchor.other_chain_check.failed", error: redact(String(error)) });
  }
}

const heartbeat = createHeartbeat(sql, "anchor", 15_000, process.env["WORKER_HEALTH_FILE"]);

const REORG_WATCH_EXTENSION_INTERVAL_MS = 60_000;
let lastReorgWatchExtension = Number.NEGATIVE_INFINITY;

/**
 * Brings this chain's watched rows up to this worker's `ANCHOR_REORG_WATCH_MS`: before the first
 * step, so a raise reaches rows confirmed before it, and then once a minute, since during a rolling
 * deploy a replica still on the shorter watch keeps confirming rows with its shorter deadline.
 *
 * Never in the way of the pass: a failure is logged under its own message and the pass goes on to
 * its step; the next run, a minute later, retries. Locked rows are skipped, not waited for
 * (`extendReorgWatch`).
 */
async function extendWatchedRows(): Promise<void> {
  if (Date.now() - lastReorgWatchExtension < REORG_WATCH_EXTENSION_INTERVAL_MS) return;
  lastReorgWatchExtension = Date.now();
  try {
    const extended = await extendReorgWatch(sql, config.chainId, config.reorgWatchMs);
    if (extended > 0) emit({ level: "info", msg: "anchor.reorg_watch.extended", transactions: extended });
  } catch (error) {
    emit({ level: "error", msg: "anchor.reorg_watch.extend_failed", error: redact(String(error)) });
  }
}

const creConfig = config.creTrigger;
let bindingRetryAfter = 0;
let nextBindingProbe = 0;
const prepareCreTrigger = async () => {
  if (Date.now() < bindingRetryAfter) return undefined;
  try {
    const identity = await readCreReceiverBinding(config.rpcUrl, config.contractAddress as `0x${string}`);
    checkWorkflowBinding(config.workflowBinding, identity);
    const trigger = createCreTrigger({ ...creConfig, ...identity });
    bindingRetryAfter = 0;
    nextBindingProbe = Date.now() + 60_000;
    return trigger;
  } catch (error) {
    bindingRetryAfter = Date.now() + 15_000;
    throw error;
  }
};
await warnOtherChainsInFlight(config.chainId, config.reorgWatchMs);

while (running) {
  try {
    const mismatch = rpcChainMismatch(config.chainId, await rpcChainId(config.rpcUrl));
    if (mismatch) throw new Error(mismatch);
    if (!running) break;
    await extendWatchedRows();
    const result = await stepCreOnce(sql, chain, config, emit, prepareCreTrigger);

    // Readiness also matters during a write freeze. Probe without sending
    // until a successful read clears a previous outage, even on an idle queue.
    if (Date.now() >= (bindingRetryAfter || nextBindingProbe)) {
      await prepareCreTrigger().catch(() => emit({ level: "warn", msg: "anchor.cre.binding_unavailable" }));
    }

    // Emit the signal even when the queue is empty — its purpose is to tell "nothing to submit"
    // apart from "worker is dead".
    await heartbeat({ chainId: config.chainId, handled: result.handled, ...(bindingRetryAfter !== 0 ? { status: "binding_unavailable" } : {}) });
    await warnOtherChainsInFlight(config.chainId, config.reorgWatchMs);

    // Wait for external progress when a trigger or transaction is pending.
    if (shouldBackOff(result)) {
      if (!result.handled) {
        const backlog = await chainBacklog(sql, config.chainId);
        if (backlog.needsAttention > 0) {
          emit({ level: "warn", msg: "anchor.needs_attention", ...backlog });
        }
      }
      await sleep(config.pollIntervalMs);
    }
  } catch (error) {
    emit({ level: "error", msg: "anchor.loop.failed", error: redact(String(error)) });
    await sleep(config.pollIntervalMs);
  }
}

emit({ level: "info", msg: "anchor.worker.stopped" });
await sql.end();
