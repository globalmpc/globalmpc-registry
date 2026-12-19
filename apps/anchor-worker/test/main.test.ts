import { generatePrivateKey } from "viem/accounts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({
  config: vi.fn(),
  sql: Object.assign(vi.fn(), { end: vi.fn() }),
  creStep: vi.fn(),
  receiverBinding: vi.fn(),
  backlog: vi.fn(),
  otherChains: vi.fn(),
  extendWatch: vi.fn(),
  heartbeat: vi.fn(),
  rpcChainId: vi.fn(),
  hasCode: vi.fn(),
  answersTag: vi.fn(),
  signals: new Map<string, () => void>(),
}));
vi.mock("postgres", () => ({ default: vi.fn(() => state.sql) }));
vi.mock("../src/anchor-config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/anchor-config.js")>()),
  loadCreAnchorConfig: state.config,
}));
vi.mock("@mpc/db", () => ({ createHeartbeat: () => state.heartbeat }));
vi.mock("../src/anchor-submitter.js", () => ({
  stepCreOnce: state.creStep,
  chainBacklog: state.backlog,
  otherChainsInFlight: state.otherChains,
  extendReorgWatch: state.extendWatch,
  shouldBackOff: (r: { handled: boolean }) => !r.handled,
}));
vi.mock("../src/viem-chain-client.js", () => ({
  createViemChainClient: () => ({}),
  readCreReceiverBinding: state.receiverBinding,
  rpcChainId: state.rpcChainId,
  contractHasCode: state.hasCode,
  rpcAnswersBlockTag: state.answersTag,
  signerAddress: () => "0xpublic",
}));
const config = {
  databaseUrl: "postgres://local/test",
  rpcUrl: "https://rpc.test/private-key",
  chainId: 31337,
  contractAddress: "0xcontract",
  confirmationDepth: 2,
  pollIntervalMs: 1,
  finalityTag: "finalized", creTrigger: {},
  reorgWatchMs: 1_800_000,
};
beforeEach(() => {
  vi.resetModules();
  state.signals.clear();
  state.config.mockReset().mockReturnValue({ ...config, creTrigger: { privateKey: generatePrivateKey() } });
  state.sql.mockReset().mockResolvedValue([]);
  state.receiverBinding.mockReset().mockResolvedValue({});
  state.sql.end.mockReset().mockResolvedValue(undefined);
  state.heartbeat.mockReset();
  // The endpoint serves whatever chain the test configured, unless a test says otherwise.
  state.rpcChainId.mockReset().mockImplementation(async () => state.config().chainId);
  state.hasCode.mockReset().mockResolvedValue(true);
  state.answersTag.mockReset().mockResolvedValue(true);
  state.backlog.mockReset().mockResolvedValue({ needsAttention: 2 });
  state.otherChains.mockReset().mockResolvedValue([]);
  state.extendWatch.mockReset().mockResolvedValue(0);
  state.creStep.mockReset().mockImplementation(async () => {
    state.signals.get("SIGTERM")!();
    return { handled: false };
  });
  vi.spyOn(process, "on").mockImplementation(((
    event: string,
    handler: () => void,
  ) => {
    state.signals.set(event, handler);
    return process;
  }) as typeof process.on);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  vi.stubGlobal("setTimeout", (fn: () => void) => {
    queueMicrotask(fn);
    return 0;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
it("skips work and heartbeats during RPC failover and resumes on recovery", async () => {
  state.rpcChainId.mockResolvedValueOnce(31337).mockResolvedValueOnce(97).mockRejectedValueOnce(new Error("offline"));
  await import("../src/main.js");
  expect(state.rpcChainId).toHaveBeenCalledTimes(4);
  expect(state.creStep).toHaveBeenCalledOnce();
  expect(state.heartbeat).toHaveBeenCalledOnce();
  expect(state.creStep.mock.invocationCallOrder[0]).toBeGreaterThan(state.rpcChainId.mock.invocationCallOrder[3]!);
});

it("heartbeats an idle queue, reports attention and closes on SIGTERM", async () => {
  await import("../src/main.js");
  expect(state.heartbeat).toHaveBeenCalledWith({ chainId: 31337, handled: false });
  expect(state.sql.end).toHaveBeenCalledOnce();
  expect(console.log).toHaveBeenCalledWith(
    expect.stringContaining('"msg":"anchor.needs_attention"'),
  );
  expect(console.log).toHaveBeenCalledWith(
    expect.stringContaining('"submissionMode":"cre"'),
  );
});
it("starts CRE receipt tracking even while the receiver is paused", async () => {
  state.config.mockReturnValue({ ...config, chainId: 97, creTrigger: {} });
  state.receiverBinding.mockRejectedValue(new Error("receiver paused"));
  state.creStep.mockImplementationOnce(async (_sql, _chain, _config, _log, prepareTrigger) => {
    await expect(prepareTrigger()).rejects.toThrow("receiver paused");
    state.signals.get("SIGTERM")!();
    return { handled: true };
  });
  await import("../src/main.js");
  expect(state.heartbeat).toHaveBeenCalledWith({ chainId: 97, handled: true, status: "binding_unavailable" });
  expect(state.creStep).toHaveBeenCalledOnce();
  expect(state.sql.end).toHaveBeenCalledOnce();
});
it("probes deferred work before the first healthy heartbeat after restart", async () => {
  state.receiverBinding.mockRejectedValue(new Error("paused"));
  await import("../src/main.js");
  expect(state.receiverBinding).toHaveBeenCalledOnce();
  expect(state.heartbeat).toHaveBeenCalledWith({ chainId: 31337, handled: false, status: "binding_unavailable" });
});

it("retains binding failures through deferred work even after the queue drains", async () => {
  state.receiverBinding.mockRejectedValue(new Error("paused"));
  state.creStep.mockImplementationOnce(async (_sql, _chain, _config, _log, prepare) => {
    await expect(prepare()).rejects.toThrow("paused");
    return { handled: true };
  }).mockResolvedValueOnce({ handled: false });
  await import("../src/main.js");
  expect(state.heartbeat.mock.calls.map(([detail]) => detail.status))
    .toEqual(["binding_unavailable", "binding_unavailable", "binding_unavailable"]);
});

it("rechecks a recovered binding when all remaining deliveries are deferred", async () => {
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  state.config.mockReturnValue({ ...config, creTrigger: { privateKey: generatePrivateKey() } });
  state.receiverBinding.mockReset().mockRejectedValueOnce(new Error("paused")).mockResolvedValue({});
  state.creStep.mockImplementationOnce(async (_sql, _chain, _config, _log, prepare) => {
    await expect(prepare()).rejects.toThrow("paused");
    return { handled: true };
  }).mockImplementationOnce(async () => {
    now += 16_000;
    state.signals.get("SIGTERM")!();
    return { handled: false };
  });
  await import("../src/main.js");
  expect(state.receiverBinding).toHaveBeenCalledTimes(2);
  expect(state.heartbeat.mock.calls.map(([detail]) => detail.status)).toEqual(["binding_unavailable", undefined]);
});

it("retains a binding failure when reconciliation drains the queue on a busy pass", async () => {
  state.receiverBinding.mockRejectedValue(new Error("paused"));
  state.creStep.mockImplementationOnce(async (_sql, _chain, _config, _log, prepare) => {
    await expect(prepare()).rejects.toThrow("paused");
    state.signals.get("SIGTERM")!();
    return { handled: true };
  });
  await import("../src/main.js");
  expect(state.heartbeat).toHaveBeenCalledWith({ chainId: 31337, handled: true, status: "binding_unavailable" });
});

it("redacts RPC credentials when a step fails and still shuts down cleanly", async () => {
  state.config.mockReturnValue({ ...config, chainId: 56 });
  state.creStep.mockImplementation(async () => {
    state.signals.get("SIGTERM")!();
    throw new Error(`RPC failed ${config.rpcUrl}`);
  });
  await import("../src/main.js");
  const logs = vi.mocked(console.log).mock.calls.flat().join("");
  expect(logs).toContain("anchor.loop.failed");
  expect(logs).not.toContain("private-key");
  expect(logs).toContain('"submissionMode":"cre"');
  expect(state.sql.end).toHaveBeenCalledOnce();
});
it("refuses to start when the RPC endpoint serves another chain", async () => {
  state.config.mockReturnValue({ ...config, chainId: 97 });
  state.rpcChainId.mockResolvedValue(5611);
  vi.spyOn(process, "exit").mockImplementation(() => {
    throw new Error("exit");
  });
  await expect(import("../src/main.js")).rejects.toThrow("exit");
  expect(process.stderr.write).toHaveBeenCalledWith(
    "CRE_CHAIN_RPC_URL serves chain 5611, but CRE_CHAIN_ID is 97; refusing to start\n",
  );
  expect(state.creStep).not.toHaveBeenCalled();
});
it("refuses to start when the anchor contract address holds no code", async () => {
  // A send to an address without code succeeds and stores nothing; the batch would read as
  // anchored while no contract holds its root.
  state.config.mockReturnValue({ ...config, chainId: 97 });
  state.hasCode.mockResolvedValue(false);
  vi.spyOn(process, "exit").mockImplementation(() => {
    throw new Error("exit");
  });
  await expect(import("../src/main.js")).rejects.toThrow("exit");
  expect(state.hasCode).toHaveBeenCalledWith(config.rpcUrl, config.contractAddress);
  expect(process.stderr.write).toHaveBeenCalledWith(
    "CRE_RECEIVER_ADDRESS has no contract code on chain 97; refusing to start\n",
  );
  expect(state.creStep).not.toHaveBeenCalled();
});
it("refuses to start when the contract code cannot be read, without printing the RPC URL", async () => {
  state.hasCode.mockRejectedValue(new Error(`HTTP request failed. URL: ${config.rpcUrl}`));
  vi.spyOn(process, "exit").mockImplementation(() => {
    throw new Error("exit");
  });
  await expect(import("../src/main.js")).rejects.toThrow("exit");
  const errors = vi.mocked(process.stderr.write).mock.calls.flat().join("");
  expect(errors).toContain("HTTP request failed");
  expect(errors).not.toContain("private-key");
  expect(state.creStep).not.toHaveBeenCalled();
});
it("refuses to start when the chain cannot be read, without printing the RPC URL", async () => {
  state.rpcChainId.mockRejectedValue(new Error(`HTTP request failed. URL: ${config.rpcUrl}`));
  vi.spyOn(process, "exit").mockImplementation(() => {
    throw new Error("exit");
  });
  await expect(import("../src/main.js")).rejects.toThrow("exit");
  const errors = vi.mocked(process.stderr.write).mock.calls.flat().join("");
  expect(errors).toContain("HTTP request failed");
  expect(errors).not.toContain("private-key");
  expect(state.creStep).not.toHaveBeenCalled();
});
it("exits with a readable configuration error before opening a database", async () => {
  state.config.mockImplementation(() => {
    throw new Error("Missing signer key");
  });
  vi.spyOn(process, "exit").mockImplementation(() => {
    throw new Error("exit");
  });
  await expect(import("../src/main.js")).rejects.toThrow("exit");
  expect(process.stderr.write).toHaveBeenCalledWith("Missing signer key\n");
  expect(state.creStep).not.toHaveBeenCalled();
});
describe("finality tag at startup", () => {
  const refusal =
    'CRE_CHAIN_RPC_URL does not answer the "finalized" block tag on chain 97; refusing to start\n';

  it("starts when the endpoint answers the configured tag", async () => {
    state.config.mockReturnValue({ ...config, chainId: 97, finalityTag: "finalized" });
    await import("../src/main.js");
    expect(state.answersTag).toHaveBeenCalledWith(config.rpcUrl, "finalized");
    expect(state.creStep).toHaveBeenCalled();
  });

  it("refuses to start when the endpoint has no block for the tag", async () => {
    // Every receipt would wait short of confirmed with finality_read_failed.
    state.config.mockReturnValue({ ...config, chainId: 97, finalityTag: "finalized" });
    state.answersTag.mockResolvedValue(false);
    vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("exit");
    });
    await expect(import("../src/main.js")).rejects.toThrow("exit");
    expect(process.stderr.write).toHaveBeenCalledWith(refusal);
    expect(state.creStep).not.toHaveBeenCalled();
  });

  it("refuses, saying the read failed and naming no URL, when the tag read fails", async () => {
    state.config.mockReturnValue({ ...config, chainId: 97, finalityTag: "finalized" });
    state.answersTag.mockRejectedValue(new Error(`unknown block tag. URL: ${config.rpcUrl}`));
    vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("exit");
    });
    await expect(import("../src/main.js")).rejects.toThrow("exit");
    const errors = vi.mocked(process.stderr.write).mock.calls.flat().join("");
    // A failed read may pass; the message does not claim the node lacks the tag.
    expect(errors).toBe(
      'CRE_CHAIN_RPC_URL could not be asked for the "finalized" block tag on chain 97; refusing to start\n',
    );
    expect(errors).not.toContain("rpc.test");
    expect(state.creStep).not.toHaveBeenCalled();
  });

});

it("warns at startup about unsettled transactions left on another chain", async () => {
  state.otherChains.mockResolvedValue([{ chainId: 97, inFlight: 3 }]);
  await import("../src/main.js");
  expect(state.otherChains).toHaveBeenCalledWith(state.sql, 31337, 1_800_000);
  const logs = vi.mocked(console.log).mock.calls.flat().join("");
  expect(logs).toContain('"msg":"anchor.other_chain_in_flight"');
  expect(logs).toContain('"chains":[{"chainId":97,"inFlight":3}]');
});

it("warns a CRE worker when batches are queued on the API's other chain", async () => {
  state.config.mockReturnValue({ ...config, chainId: 97, creTrigger: {} });
  state.otherChains.mockResolvedValue([{ chainId: 31337, inFlight: 1 }]);
  state.creStep.mockImplementationOnce(async () => {
    state.signals.get("SIGTERM")!();
    return { handled: false };
  });
  await import("../src/main.js");
  expect(state.otherChains).toHaveBeenCalledWith(state.sql, 97, config.reorgWatchMs);
  const logs = vi.mocked(console.log).mock.calls.flat().join("");
  expect(logs).toContain('"msg":"anchor.other_chain_in_flight"');
  expect(logs).toContain('"chains":[{"chainId":31337,"inFlight":1}]');
});

it("stays quiet when no other chain has unsettled transactions", async () => {
  await import("../src/main.js");
  const logs = vi.mocked(console.log).mock.calls.flat().join("");
  expect(logs).not.toContain("anchor.other_chain_in_flight");
});

it("warns again on a busy pass once the interval has passed", async () => {
  // A busy worker never has an idle pass: the warning must not depend on one.
  let now = 1_000_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  state.otherChains.mockResolvedValue([{ chainId: 97, inFlight: 1 }]);
  let passes = 0;
  state.creStep.mockImplementation(async () => {
    passes += 1;
    // Within the interval, then past it.
    now += passes === 1 ? 30_000 : 31_000;
    if (passes === 3) state.signals.get("SIGTERM")!();
    return { handled: true };
  });
  await import("../src/main.js");
  // At startup, then on the third pass (61 s later); the second (30 s) is throttled.
  expect(state.otherChains).toHaveBeenCalledTimes(2);
  const warnings = vi
    .mocked(console.log)
    .mock.calls.flat()
    .filter((line) => String(line).includes('"msg":"anchor.other_chain_in_flight"'));
  expect(warnings).toHaveLength(2);
});

it("keeps stepping when the other-chain count fails on a busy pass", async () => {
  let now = 1_000_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  state.otherChains
    .mockResolvedValueOnce([])
    .mockRejectedValueOnce(new Error(`count failed ${config.rpcUrl}`));
  let passes = 0;
  state.creStep.mockImplementation(async () => {
    passes += 1;
    now += 61_000;
    if (passes === 2) state.signals.get("SIGTERM")!();
    return { handled: true };
  });
  await import("../src/main.js");
  expect(passes).toBe(2);
  const logs = vi.mocked(console.log).mock.calls.flat().join("");
  // Its own message: the pass went on, so it is not reported as a failed pass.
  expect(logs).toContain('"msg":"anchor.other_chain_check.failed"');
  expect(logs).not.toContain("anchor.loop.failed");
  expect(logs).not.toContain("private-key");
  expect(state.sql.end).toHaveBeenCalledOnce();
});

it("extends this chain's watched rows to the configured watch before the first step", async () => {
  const order: string[] = [];
  state.extendWatch.mockImplementation(async () => {
    order.push("extend");
    return 2;
  });
  state.creStep.mockImplementation(async () => {
    order.push("step");
    state.signals.get("SIGTERM")!();
    return { handled: false };
  });
  await import("../src/main.js");
  expect(state.extendWatch).toHaveBeenCalledWith(state.sql, 31337, 1_800_000);
  expect(order).toEqual(["extend", "step"]);
  const logs = vi.mocked(console.log).mock.calls.flat().join("");
  expect(logs).toContain('"msg":"anchor.reorg_watch.extended","transactions":2');
});

it("logs a failed watch extension under its own message and still steps", async () => {
  state.extendWatch.mockRejectedValue(new Error(`db down ${config.rpcUrl}`));
  await import("../src/main.js");
  expect(state.creStep).toHaveBeenCalledOnce();
  const logs = vi.mocked(console.log).mock.calls.flat().join("");
  expect(logs).toContain('"msg":"anchor.reorg_watch.extend_failed"');
  expect(logs).not.toContain("anchor.loop.failed");
  expect(logs).not.toContain("private-key");
  expect(logs).toContain("[rpc-url]");
});

it("extends again once a minute, so rows a shorter-watch replica confirms are reached", async () => {
  let now = 1_000_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  let passes = 0;
  state.creStep.mockImplementation(async () => {
    passes += 1;
    now += passes === 1 ? 30_000 : 31_000;
    if (passes === 3) state.signals.get("SIGTERM")!();
    return { handled: true };
  });
  await import("../src/main.js");
  // Before the first pass, then on the third (61 s later); the second (30 s) is throttled.
  expect(state.extendWatch).toHaveBeenCalledTimes(2);
});

it("hands the submitter the same redactor it logs with", async () => {
  let seen: { redact?: (text: string) => string } | undefined;
  state.creStep.mockImplementation(async (...args: unknown[]) => {
    seen = args[2] as typeof seen;
    state.signals.get("SIGTERM")!();
    return { handled: false };
  });
  await import("../src/main.js");
  expect(seen?.redact?.(`GET ${config.rpcUrl}`)).toBe("GET [rpc-url]");
});
