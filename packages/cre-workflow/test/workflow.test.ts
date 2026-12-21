import { describe, expect, vi } from "vitest";
import { test, EvmMock, HttpActionsMock, REPORT_METADATA_HEADER_LENGTH } from "@chainlink/cre-sdk/test";
import { consensusIdenticalAggregation, type CronPayload, type HTTPPayload } from "@chainlink/cre-sdk";
import { bytesToHex, decodeAbiParameters, getAddress } from "viem";
import {
  BSC_TESTNET_SELECTOR, chainSelector, validateConfig, ERRORS, MAX_REPORT_BYTES, executionKey, parseConfig, receiverReportAbi, validateReport, type Config,
} from "../src/protocol.js";
import { initWorkflow, onAnchor, onCron, requestRegistryReport } from "../src/workflow.js";
import {
  base64, cronPayload, encode, errorOf, evmMock, fixture, respondWith, successfulDelivery, testRuntime,
  type Delivery,
} from "./fixtures.js";

const decodeReport = (rawReport: Uint8Array) =>
  decodeAbiParameters(receiverReportAbi, bytesToHex(rawReport.slice(REPORT_METADATA_HEADER_LENGTH)));

describe("SDKWorkflow", () => {
  test("requires an explicit HTTP-only mainnet configuration", () => {
    const { config } = fixture();
    const main = { ...config, chainId: "56", chainName: "binance_smart_chain-mainnet",
      anchorTriggerSigner: config.receiver, batchLookupUrl: "https://registry.example/api/v1/public/cre-batches",
      schedule: "", workflowEpoch: "1" };
    for (const patch of [{ chainId: "97" }, { chainName: "binance_smart_chain-testnet" },
      { anchorTriggerSigner: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" },
      { anchorTriggerSigner: "0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a" },
      { schedule: config.schedule }, { workflowEpoch: undefined }, { anchorTriggerSigner: undefined },
      { allowLocalHttp: true }, { batchLookupUrl: "http://localhost/api/v1/public/cre-batches" }]) {
      expect(() => validateConfig({ ...main, ...patch })).toThrow();
    }
  });

  for (const [chainId, chainName, selector] of [
    ["31337", "anvil-devnet", 7759470850252068959n],
    ["97", "binance_smart_chain-testnet", BSC_TESTNET_SELECTOR],
    ["56", "binance_smart_chain-mainnet", 11344663589394136015n],
  ] as const) test(`delivers an HTTP-only batch to ${chainName}`, () => {
    const config = { ...fixture().config, chainId, chainName };
    const batchLookupUrl = "https://registry.example/api/v1/public/cre-batches";
    const anchorConfig = { ...config, receiver: getAddress(config.receiver), schedule: "", anchorTriggerSigner: config.receiver, workflowEpoch: "2", batchLookupUrl };
    expect(initWorkflow(anchorConfig)).toHaveLength(1);
    const batch = {
      chainId: config.chainId, receiver: config.receiver, workflowEpoch: "2", batchId: `0x${"31".repeat(32)}`,
      lookupToken: "x".repeat(43),
    };
    const canonical = {
      batchId: batch.batchId, root: `0x${"32".repeat(32)}`,
      manifestHash: `0x${"33".repeat(32)}`, recordCount: 2, schemaVersion: 1,
    };
    HttpActionsMock.testInstance().sendRequest = request => {
      expect(request.url).toBe(`${batchLookupUrl}/${batch.batchId}/${config.receiver}`);
      expect(request.method).toBe("GET");
      expect(request.multiHeaders["Authorization"]?.values).toEqual([`Bearer ${batch.lookupToken}`]);
      return { statusCode: 200, body: base64(JSON.stringify(canonical)) };
    };
    let writes = 0;
    EvmMock.testInstance(selector).writeReport = request => {
      const payload = request.report!.rawReport.slice(REPORT_METADATA_HEADER_LENGTH);
      expect(payload).toHaveLength(352);
      expect(BigInt(bytesToHex(payload.slice(32, 64)))).toBe(BigInt(chainId));
      expect(bytesToHex(payload.slice(192, 224))).toBe(batch.batchId);
      writes++;
      return successfulDelivery();
    };
    const runtime = testRuntime(anchorConfig);
    const input = (data: unknown) => ({ input: encode(data) }) as HTTPPayload;
    expect(() => onAnchor(runtime, input({ ...batch, workflowEpoch: "1" }))).toThrow(ERRORS.identity);
    expect(() => onAnchor(runtime, input({ ...batch, root: canonical.root }))).toThrow(ERRORS.reportInvalid);
    expect(onAnchor(runtime, input(batch))).toBe(`0x${"03".repeat(32)}`);
    const clock = vi.spyOn(runtime, "now").mockReturnValueOnce(new Date(0)).mockReturnValue(new Date(3_601_000));
    expect(() => onAnchor(runtime, input(batch))).toThrow(ERRORS.lifetime);
    clock.mockRestore();
    expect(writes).toBe(1);
  });

  test("routes BSC Testnet reports to97 without accepting another chain name or report domain", () => {
    const { config, report } = fixture();
    config.chainId = "97"; config.chainName = "binance_smart_chain-testnet"; report.chainId = "97";
    expect(chainSelector(validateConfig(config))).toBe(BSC_TESTNET_SELECTOR);
    respondWith(report);
    let writes = 0;
    EvmMock.testInstance(BSC_TESTNET_SELECTOR).writeReport = request => {
      writes++; expect(decodeReport(request.report!.rawReport)[0]).toBe(97n); return successfulDelivery();
    };
    expect(onCron(testRuntime(config), cronPayload())).toMatch(/^0x[0-9a-f]{64}$/);
    expect(writes).toBe(1);
    expect(() => validateConfig({ ...config, chainName: "binance_smart_chain-testnet-opbnb-1" })).toThrow(ERRORS.chain);
    expect(() => validateReport(JSON.stringify({ ...report, chainId: "5611" }), config)).toThrow(ERRORS.identity);
  });

  test("rejects the retired chain and selector pair", () => {
    const { config } = fixture();
    expect(() => validateConfig({ ...config, chainId: "5611", chainName: "binance_smart_chain-testnet-opbnb-1" })).toThrow(ERRORS.chain);
  });

  test("signs the configured receiver epoch and derives a separate retry key after rotation", () => {
    const { config, report } = fixture();
    const rotated = { ...config, workflowEpoch: "3" };
    expect(executionKey(rotated, 1700000000n, 0)).not.toBe(executionKey(config, 1700000000n, 0));
    expect(() => validateConfig({ ...config, workflowEpoch: "0" })).toThrow(ERRORS.configInvalid);
    respondWith(report);
    evmMock().writeReport = request => {
      expect(decodeReport(request.report!.rawReport)[9]).toBe(3n);
      return successfulDelivery();
    };
    expect(onCron(testRuntime(rotated), cronPayload())).toMatch(/^0x[0-9a-f]{64}$/);
  });

  const diagnostic = { message: "private diagnostic", correlationId: "request-1" };
  for (const [statusCode, code] of [[409, "CONCURRENT_REQUEST"], [503, "PUBLICATION_EVIDENCE_BUSY"], [503, "CRE_CLOCK_BEHIND"]] as const) {
    test(`retries ${statusCode} ${code} once with the original execution key`, () => {
      const { config, report } = fixture();
      const conflict = { statusCode, body: base64(JSON.stringify({
        ...diagnostic, code, retryable: true, details: { reason: "busy" },
      })) };
      for (const persistent of [false, true]) {
        const runtime = testRuntime(config);
        const sign = vi.spyOn(runtime, "report");
        const write = vi.fn(() => successfulDelivery());
        evmMock().writeReport = write;
        const methods: string[] = [];
        HttpActionsMock.testInstance().sendRequest = request => {
          methods.push(request.method);
          expect(request.multiHeaders["Idempotency-Key"]?.values).toEqual([executionKey(config, 1700000000n, 0)]);
          if (request.method === "GET" && (methods.length === 2 || persistent)) return conflict;
          return { statusCode: 200, body: base64(JSON.stringify(report)) };
        };
        if (persistent) expect(() => onCron(runtime, cronPayload())).toThrow(ERRORS.request);
        else expect(onCron(runtime, cronPayload())).toBe(`0x${"03".repeat(32)}`);
        expect(methods).toEqual(["POST", "GET", "GET"]);
        expect(runtime.getLogs().join("\n")).not.toContain("private");
        expect(sign).toHaveBeenCalledTimes(persistent ? 0 : 1);
        expect(write).toHaveBeenCalledTimes(persistent ? 0 : 1);
        sign.mockRestore();
      }
    });
  }

  test("waits for clock progress between verification attempts without another POST", () => {
    const { config, report } = fixture();
    const runtime = testRuntime(config);
    const events: string[] = [];
    HttpActionsMock.testInstance().sendRequest = request => {
      events.push(request.method);
      if (events.length === 2) return { statusCode: 503,
        body: base64(JSON.stringify({ ...diagnostic, code: "CRE_CLOCK_BEHIND", retryable: true })) };
      return { statusCode: 200, body: base64(JSON.stringify(report)) };
    };
    const result = runtime.runInNodeMode(node => {
      Object.defineProperty(node, "sleep", { value: (ms: number) => events.push(`wait ${ms}`) });
      return requestRegistryReport(node, "test-token", executionKey(config, 1700000000n, 0));
    }, consensusIdenticalAggregation<string>())().result();
    expect(JSON.parse(result)).toEqual(report);
    expect(events).toEqual(["POST", "GET", "wait 1000", "GET"]);
  });

  for (const host of ["missing", "throwing"]) {
    test(`stops before retry and signing when host sleep is ${host}`, () => {
      const { config, report } = fixture();
      const runtime = testRuntime(config);
      const run = runtime.runInNodeMode.bind(runtime);
      const sleep = vi.fn(() => { throw new Error("private host failure"); });
      runtime.runInNodeMode = (fn, aggregation, options) => {
        const wrapped: typeof fn = (node, ...args) => {
          Object.defineProperty(node, "sleep", { value: host === "missing" ? undefined : sleep });
          return fn(node, ...args);
        };
        return run(wrapped, aggregation, options);
      };
      const sign = vi.spyOn(runtime, "report");
      const write = vi.fn(() => successfulDelivery());
      evmMock().writeReport = write;
      const methods: string[] = [];
      HttpActionsMock.testInstance().sendRequest = request => {
        methods.push(request.method);
        if (methods.length === 2) return { statusCode: 503,
          body: base64(JSON.stringify({ ...diagnostic, code: "CRE_CLOCK_BEHIND", retryable: true })) };
        return { statusCode: 200, body: base64(JSON.stringify(report)) };
      };
      expect(errorOf(() => onCron(runtime, cronPayload())).message).toBe(ERRORS.request);
      expect(methods).toEqual(["POST", "GET"]);
      expect(sleep).toHaveBeenCalledTimes(host === "missing" ? 0 : 1);
      expect(runtime.getLogs().join("\n")).not.toContain("private");
      expect(sign).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
      sign.mockRestore();
    });
  }

  for (const reason of ["PUBLICATION_EVIDENCE_BUSY", "CRE_CLOCK_BEHIND"]) {
    test(`revalidates the final GET after ${reason} before signing`, () => {
      const { config, report } = fixture();
      for (const outcome of ["expired", "changed", "conflict", "oversized", "timeout"]) {
        const runtime = testRuntime(config);
        const sign = vi.spyOn(runtime, "report");
        const write = vi.fn(() => successfulDelivery());
        evmMock().writeReport = write;
        let now = Number(report.observedAt) * 1000;
        runtime.setTimeProvider(() => now);
        const methods: string[] = [];
        HttpActionsMock.testInstance().sendRequest = request => {
          methods.push(request.method);
          if (methods.length === 1) return { statusCode: 200, body: base64(JSON.stringify(report)) };
          if (methods.length === 2) return { statusCode: 503, body: base64(JSON.stringify({
            ...diagnostic, code: reason, retryable: true,
          })) };
          if (outcome === "timeout") throw new Error("private provider details");
          if (outcome === "oversized") return { statusCode: 200, body: base64("x".repeat(MAX_REPORT_BYTES + 1)) };
          if (outcome === "conflict") return { statusCode: 409, body: base64(JSON.stringify({
            ...diagnostic, code: "CONCURRENT_REQUEST", retryable: true,
          })) };
          if (outcome === "expired") now = Number(report.validUntil) * 1000;
          const result = outcome === "changed" ? { ...report, sequence: "2" } : report;
          return { statusCode: 200, body: base64(JSON.stringify(result)) };
        };
        const expected = outcome === "expired" ? ERRORS.lifetime : outcome === "changed" ? ERRORS.content : ERRORS.request;
        expect(errorOf(() => onCron(runtime, cronPayload())).message).toBe(expected);
        expect(methods).toEqual(["POST", "GET", "GET"]);
        expect(sign).not.toHaveBeenCalled();
        expect(write).not.toHaveBeenCalled();
        sign.mockRestore();
      }
    });
  }

  test("never requests a signature after a failed or conflicting publication GET", () => {
    const { config, report } = fixture();
    const write = vi.fn(() => successfulDelivery());
    evmMock().writeReport = write;
    const ok = (value: unknown) => ({ statusCode: 200, body: base64(JSON.stringify(value)) });
    for (const [verify, expectedError] of [
      ...[{ registryVersion: "2" }, { contentHash: `0x${"33".repeat(32)}` }, { status: 3 }, { sequence: "2" }]
        .map(change => [() => ok({ ...report, ...change }), ERRORS.content] as const),
      ...[{ code: "CONCURRENT_REQUEST", retryable: false }, { code: "CRE_OBSERVATION_EXPIRED", retryable: true },
        { code: "CONCURRENT_REQUEST", retryable: "true" }]
        .map(body => [() => ({ statusCode: 409, body: base64(JSON.stringify({ ...diagnostic, ...body })) }), ERRORS.request] as const),
      ...([[409, "CONCURRENT_REQUEST"], [503, "PUBLICATION_EVIDENCE_BUSY"], [503, "CRE_CLOCK_BEHIND"]] as const)
        .flatMap(([statusCode, code]) => [
          { message: undefined }, { message: 42 }, { correlationId: undefined }, { correlationId: 42 },
          { details: null }, { details: [] }, { details: "private" }, { unexpected: true },
          { message: "x".repeat(MAX_REPORT_BYTES) },
        ].map(change => [() => ({ statusCode, body: base64(JSON.stringify({
          ...diagnostic, code, retryable: true, ...change,
        })) }), ERRORS.request] as const)),
      ...([[409, "PUBLICATION_EVIDENCE_BUSY", true], [503, "CONCURRENT_REQUEST", true],
        [503, "CRE_CLOCK_BEHIND", false], [409, "CRE_CLOCK_BEHIND", true],
        [503, "PUBLICATION_EVIDENCE_BUSY", false], [409, "CRE_DESTINATION_CHANGED", false]] as const)
        .map(([statusCode, code, retryable]) => [() => ({ statusCode, body: base64(JSON.stringify({ ...diagnostic, code, retryable })) }), ERRORS.request] as const),
      [() => ({ statusCode: 409, body: base64("private invalid JSON") }), ERRORS.request] as const,
      [() => ({ statusCode: 503, body: base64("private upstream diagnostic") }), ERRORS.request] as const,
      [() => { throw new Error("private transport diagnostic"); }, ERRORS.request] as const,
      [() => ({ statusCode: 200, body: base64("invalid JSON") }), ERRORS.reportInvalid] as const,
      [() => ({ statusCode: 200, body: base64("x".repeat(MAX_REPORT_BYTES + 1)) }), ERRORS.request] as const,
    ]) {
      const runtime = testRuntime(config);
      const sign = vi.spyOn(runtime, "report");
      const methods: string[] = [];
      HttpActionsMock.testInstance().sendRequest = request => {
        methods.push(request.method);
        return request.method === "POST" ? ok(report) : verify();
      };
      const error = errorOf(() => onCron(runtime, cronPayload()));
      expect(error.message).toBe(expectedError);
      expect(runtime.getLogs().join("\n")).not.toContain("private");
      expect(methods).toEqual(["POST", "GET"]);
      expect(sign).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
      sign.mockRestore();
    }
  });

  test("does not sign a future observation", () => {
    const { config, report } = fixture();
    const runtime = testRuntime(config);
    runtime.setTimeProvider(() => 1699999999999);
    respondWith(report);
    runtime.report = (() => { throw new Error("unexpected signature"); }) as never;
    expect(() => onCron(runtime, cronPayload())).toThrow(ERRORS.lifetime);
  });

  test("does not sign an observation that expires during the publication check", () => {
    const { config, report } = fixture();
    const runtime = testRuntime({ ...config, ttlSeconds: "1" });
    let now = 1700000000000;
    runtime.setTimeProvider(() => now);
    let signatures = 0;
    runtime.report = (() => { signatures++; throw new Error("unexpected signature"); }) as never;
    HttpActionsMock.testInstance().sendRequest = request => {
      if (request.method === "GET") now += 1000;
      return { statusCode: 200, body: base64(JSON.stringify({ ...report, validUntil: "1700000001" })) };
    };
    expect(() => onCron(runtime, cronPayload())).toThrow(ERRORS.lifetime);
    expect(signatures).toBe(0);
  });

  test("relays one validated report through the real handler", () => {
    const { config, report } = fixture();
    const runtime = testRuntime(config);
    let calls = 0;
    let writes = 0;
    HttpActionsMock.testInstance().sendRequest = (request) => {
      calls += 1;
      if (request.method === "GET") {
        expect(request.url).toBe(`${config.reportUrl}/${report.sequence}/publication`);
        expect(request.multiHeaders["Idempotency-Key"]?.values).toEqual([executionKey(config, 1700000000n, 0)]);
        expect(request.multiHeaders["Authorization"]?.values).toEqual(["Bearer test-token"]);
        expect(request.cacheSettings?.store).toBe(false);
        return { statusCode: 200, body: base64(JSON.stringify(report)) };
      }
      expect(request.url).toBe(config.reportUrl);
      expect(request.method).toBe("POST");
      expect(request.multiHeaders["Authorization"]?.values).toEqual(["Bearer test-token"]);
      expect(request.multiHeaders["Content-Type"]?.values).toEqual(["application/json"]);
      expect(request.multiHeaders["Idempotency-Key"]?.values).toEqual([executionKey(config, 1700000000n, 0)]);
      // The CRE HTTP capability caps timeouts at 10 seconds; responses must not be cached.
      expect(request.timeout?.seconds).toBe(10n);
      expect(request.timeout?.nanos ?? 0).toBe(0);
      expect(request.cacheSettings?.store).toBe(false);
      expect(JSON.parse(new TextDecoder().decode(request.body))).toStrictEqual({
        publicKey: config.publicKey, chainId: config.chainId, receiver: config.receiver, ttlSeconds: config.ttlSeconds, ordered: true, workflowEpoch: config.workflowEpoch ?? "1",
      });
      return { statusCode: 200, body: base64(JSON.stringify(report)) };
    };
    evmMock().writeReport = (request) => {
      writes += 1;
      expect(bytesToHex(request.receiver)).toBe(config.receiver);
      const decoded = decodeReport(request.report!.rawReport);
      // viem decodes addresses in EIP-55 checksum case.
      expect([decoded[0], decoded[1].toLowerCase(), ...decoded.slice(2)]).toEqual([31337n, config.receiver, report.recordId, 1n, report.contentHash, 1700000000n,
        1700000300n, 9007199254740993n, 2, 1n]);
      expect(request.gasConfig?.gasLimit).toBe(500000n);
      return successfulDelivery();
    };
    expect(onCron(runtime, cronPayload())).toBe(`0x${"03".repeat(32)}`);
    expect([calls, writes]).toEqual([2, 1]);
    expect(runtime.getLogs().join("\n")).toContain("Registry status report delivered");
    expect(runtime.getLogs().join("\n")).not.toContain("test-token");
    expect(initWorkflow(config)).toHaveLength(1);
  });
});

describe("HTTPFailures", () => {
  for (const code of [301, 401, 403, 409, 429, 500]) {
    test(`${code}`, () => {
      const { config } = fixture();
      const runtime = testRuntime(config);
      respondWith("SECRET", code);
      expect(errorOf(() => onCron(runtime, cronPayload())).message).toBe(ERRORS.request);
    });
  }
  test("transport-error-redacted", () => {
    const { config } = fixture();
    const runtime = testRuntime(config);
    HttpActionsMock.testInstance().sendRequest = () => {
      throw new Error("SECRET upstream token test-token");
    };
    const error = errorOf(() => onCron(runtime, cronPayload()));
    expect(error.message).toBe(ERRORS.request);
    expect(runtime.getLogs().join("\n")).not.toMatch(/SECRET|test-token/);
  });
});

describe("MalformedReports", () => {
  const cases: Record<string, Record<string, unknown>> = {
    chain: { chainId: "1" }, receiver: { receiver: `0x${"33".repeat(20)}` }, record: { recordId: `0x${"44".repeat(32)}` },
    "version-zero": { registryVersion: "0" }, overflow: { sequence: "18446744073709551616" }, fraction: { sequence: "1.5" },
    "json-number": { sequence: 1 }, lifetime: { validUntil: "1700000301" }, "nonpositive-lifetime": { validUntil: "1700000000" },
    status: { status: 6 }, "negative-status": { status: -1 }, "unknown-field": { privateData: "SECRET" },
    "zero-hash": { contentHash: `0x${"00".repeat(32)}` },
  };
  for (const [name, mutation] of Object.entries(cases)) {
    test(name, () => {
      const { config, report } = fixture();
      const error = errorOf(() => validateReport(JSON.stringify({ ...report, ...mutation }), config));
      expect(Object.values(ERRORS)).toContain(error.message);
      expect(error.message).not.toContain("SECRET");
    });
  }
  const bodies: Record<string, string> = {
    syntax: "SECRET invalid JSON", array: "[]", null: "null", oversize: "x".repeat(MAX_REPORT_BYTES + 1),
  };
  for (const [name, body] of Object.entries(bodies)) {
    test(name, () => {
      const { config } = fixture();
      const runtime = testRuntime(config);
      respondWith(body);
      const error = errorOf(() => onCron(runtime, cronPayload()));
      expect(Object.values(ERRORS)).toContain(error.message);
      expect(error.message).not.toContain("SECRET");
    });
  }
});

describe("ConfigurationBoundaries", () => {
  test("rejects malformed and zero HTTP signer addresses", () => {
    const { config } = fixture();
    for (const anchorTriggerSigner of ["not-an-address", `0x${"0".repeat(40)}`]) {
      expect(() => validateConfig({ ...config, anchorTriggerSigner })).toThrow(ERRORS.configInvalid);
    }
  });

  test("requires a trigger and lets HTTP-only configs omit project observation settings", () => {
    const { config } = fixture();
    const { reportUrl, publicKey, workflowEpoch, ...batchConfig } = config;
    expect(() => validateConfig({ ...config, schedule: "" })).toThrow(ERRORS.configInvalid);
    expect(validateConfig({ ...batchConfig, schedule: "", anchorTriggerSigner: config.receiver, batchLookupUrl: "https://registry.example/api/v1/public/cre-batches" }))
      .toMatchObject({ workflowEpoch: "1", schedule: "" });
    expect(() => validateConfig(batchConfig)).toThrow(ERRORS.configInvalid);
  });

  const cases: Record<string, unknown>[] = [
    { reportUrl: "http://registry.example/api/v1/projects/00000000-0000-4000-8000-000000000001/cre-reports" },
    { reportUrl: "https://user:password@registry.example/api/v1/projects/00000000-0000-4000-8000-000000000001/cre-reports" },
    { reportUrl: "https://registry.example/api/v1/projects/00000000-0000-4000-8000-000000000001/cre-reports?token=x" },
    { reportUrl: "http://127.0.0.2/api/v1/projects/00000000-0000-4000-8000-000000000001/cre-reports", allowLocalHttp: true },
    { chainName: "ethereum-mainnet", chainId: "1" }, { receiver: `0x${"00".repeat(20)}` },
    { collectUrl: "https://registry.example/collect" }, { collectBody: {} }, { ttlSeconds: "3601" }, { gasLimit: "0" },
  ];
  cases.forEach((mutation, index) => {
    test(`${index}`, () => {
      const { config } = fixture();
      expect(() => parseConfig(encode({ ...config, ...mutation }))).toThrow();
    });
  });
  test("explicit-loopback", () => {
    const { config } = fixture();
    for (const origin of ["http://127.0.0.1:3001", "http://localhost:3001", "http://[::1]:3001"]) {
      const reportUrl = config.reportUrl.replace("https://registry.example", origin);
      expect(parseConfig(encode({ ...config, reportUrl, allowLocalHttp: true })).reportUrl).toBe(reportUrl);
      expect(() => parseConfig(encode({ ...config, reportUrl }))).toThrow(ERRORS.https);
    }
  });
});

describe("DeliveryFailures", () => {
  const cases: Record<string, (result: Delivery) => void> = {
    fatal: (result) => { result.txStatus = "TX_STATUS_FATAL"; },
    reverted: (result) => { result.txStatus = "TX_STATUS_REVERTED"; },
    "consumer-reverted": (result) => { result.receiverContractExecutionStatus = "RECEIVER_CONTRACT_EXECUTION_STATUS_REVERTED"; },
    "consumer-unknown": (result) => { delete result.receiverContractExecutionStatus; },
    "hash-missing": (result) => { delete result.txHash; },
  };
  for (const [name, modify] of Object.entries(cases)) {
    test(name, () => {
      const { config, report } = fixture();
      const runtime = testRuntime(config);
      respondWith(report);
      evmMock().writeReport = () => {
        const result = successfulDelivery();
        modify(result);
        return result;
      };
      expect(errorOf(() => onCron(runtime, cronPayload())).message).toBe(ERRORS.delivery);
    });
  }
});

describe("ExecutionIdentity", () => {
  test("binds receiver case-insensitively, TTL and scheduled time", () => {
    const { config } = fixture();
    const key = executionKey(config, 1700000000n, 0);
    expect(executionKey({ ...config, receiver: config.receiver.toUpperCase().replace("0X", "0x") }, 1700000000n, 0)).toBe(key);
    expect(executionKey({ ...config, ttlSeconds: "301" }, 1700000000n, 0)).not.toBe(key);
    expect(executionKey(config, 1700000001n, 0)).not.toBe(key);
    expect(executionKey(config, 1700000000n, 1)).not.toBe(key);
    expect(() => onCron(testRuntime(config), {} as CronPayload)).toThrow(ERRORS.cronMissing);
  });
});

describe("MissingCredential", () => {
  for (const [name, token] of [["absent", null], ["malformed", "bad token\n"]] as const) {
    test(name, () => {
      const { config, report } = fixture();
      const responder = respondWith(report);
      expect(() => onCron(testRuntime(config, token), cronPayload())).toThrow(ERRORS.credential);
      expect(responder.calls()).toBe(0);
    });
  }
});

describe("StatusPreservation", () => {
  for (const status of [1, 2, 3, 4, 5]) {
    test(`${status}`, () => {
      const { config, report } = fixture();
      respondWith({ ...report, status });
      evmMock().writeReport = (request) => {
        expect(decodeReport(request.report!.rawReport)[8]).toBe(status);
        return successfulDelivery();
      };
      expect(onCron(testRuntime(config), cronPayload())).toBe(`0x${"03".repeat(32)}`);
    });
  }
});

describe("RequiredReportFields", () => {
  for (const field of ["chainId", "receiver", "recordId", "registryVersion", "contentHash", "observedAt", "validUntil", "sequence", "status"]) {
    test(field, () => {
      const { config, report } = fixture();
      const input: Record<string, unknown> = { ...report };
      delete input[field];
      expect(() => validateReport(JSON.stringify(input), config)).toThrow(ERRORS.reportInvalid);
    });
  }
});

describe("InvalidScheduledTime", () => {
  const payloads: Record<string, CronPayload | undefined> = {
    nil: undefined,
    missing: {} as CronPayload,
    zero: cronPayload(0n),
    negative: cronPayload(-1n),
    "invalid-nanos": cronPayload(1700000000n, 1_000_000_000),
    "negative-nanos": cronPayload(1700000000n, -1),
    "fractional-nanos": cronPayload(1700000000n, 0.5),
    "out-of-range": cronPayload(253402300800n),
  };
  for (const [name, payload] of Object.entries(payloads)) {
    test(name, () => {
      const { config, report } = fixture();
      const responder = respondWith(report);
      expect(() => onCron(testRuntime(config), payload)).toThrow();
      expect(responder.calls()).toBe(0);
    });
  }
  test("unsafe-number-seconds", () => {
    const { config, report } = fixture();
    const responder = respondWith(report);
    const payload = { scheduledExecutionTime: { seconds: 2 ** 60, nanos: 0 } } as unknown as CronPayload;
    expect(() => onCron(testRuntime(config), payload)).toThrow(ERRORS.cronInvalid);
    expect(() => executionKey(config, 0n, 0)).toThrow(ERRORS.scheduledTime);
    expect(responder.calls()).toBe(0);
  });
});

describe("ConfigurationInputLimits", () => {
  const cases: Record<string, (config: Config) => void> = {
    "empty-public-key": (c) => { c.publicKey = ""; }, "public-key-limit": (c) => { c.publicKey = "x".repeat(201); },
    // 101 UTF-8 bytes in 51 UTF-16 code units: the limit counts bytes, as before.
    "public-key-byte-limit": (c) => { c.publicKey = "é".repeat(100) + "x"; },
    "lone-surrogate": (c) => { c.publicKey = "a\uD800b"; },
    "empty-schedule": (c) => { c.schedule = ""; }, "schedule-limit": (c) => { c.schedule = "x".repeat(101); },
    "negative-ttl": (c) => { c.ttlSeconds = "-1"; }, "ttl-overflow": (c) => { c.ttlSeconds = "18446744073709551616"; },
    "gas-fraction": (c) => { c.gasLimit = "1.1"; }, "numeric-input-limit": (c) => { c.gasLimit = "9".repeat(79); },
    "url-limit": (c) => { c.reportUrl = "x".repeat(2049); },
    "encoded-path": (c) => { c.reportUrl = c.reportUrl.replace("/api/", "/%61pi/"); },
    fragment: (c) => { c.reportUrl += "#"; }, "empty-query": (c) => { c.reportUrl += "?"; },
    port: (c) => { c.reportUrl = c.reportUrl.replace("registry.example", "registry.example:65536"); },
    "port-zero": (c) => { c.reportUrl = c.reportUrl.replace("registry.example", "registry.example:0"); },
    "unparseable-host": (c) => { c.reportUrl = c.reportUrl.replace("registry.example", "999.1.1.1"); },
    "dot-segment": (c) => { c.reportUrl = c.reportUrl.replace("/api/", "/x/../api/"); },
  };
  for (const [name, modify] of Object.entries(cases)) {
    test(name, () => {
      const { config } = fixture();
      modify(config);
      expect(() => parseConfig(encode(config))).toThrow();
    });
  }
  test("document-limits", () => {
    const { config } = fixture();
    expect(() => parseConfig(new Uint8Array(MAX_REPORT_BYTES + 1).fill(120))).toThrow(ERRORS.configTooLarge);
    expect(() => parseConfig(new TextEncoder().encode(`${JSON.stringify(config)} {}`))).toThrow(ERRORS.configInvalid);
    expect(() => parseConfig(encode({ ...config, allowLocalHttp: "yes" }))).toThrow(ERRORS.configInvalid);
    expect(() => initWorkflow(null as unknown as Config)).toThrow(ERRORS.configInvalid);
    const { allowLocalHttp: _omitted, ...withoutFlag } = config;
    expect(parseConfig(encode(withoutFlag)).allowLocalHttp).toBe(false);
    expect(parseConfig(encode({ ...config, reportUrl: config.reportUrl.replace(".example", ".example:8443") })).reportUrl)
      .toContain(":8443/");
  });
});

describe("ReceiverCanonicalization", () => {
  test("normalizes configured receiver in config, request body and delivery", () => {
    const { config, report } = fixture();
    const upper = { ...config, receiver: `0x${config.receiver.slice(2).toUpperCase()}` };
    const parsed = parseConfig(encode(upper));
    expect(parsed.receiver).toBe(config.receiver);
    const runtime = testRuntime(upper);
    HttpActionsMock.testInstance().sendRequest = (request) => {
      if (request.method === "POST") expect(JSON.parse(new TextDecoder().decode(request.body)).receiver).toBe(config.receiver);
      return { statusCode: 200, body: base64(JSON.stringify(report)) };
    };
    evmMock().writeReport = (request) => {
      expect(bytesToHex(request.receiver)).toBe(config.receiver);
      return successfulDelivery();
    };
    expect(onCron(runtime, cronPayload())).toBe(`0x${"03".repeat(32)}`);
  });
  test("rejects a non-canonical receiver from the API", () => {
    // Stricter than the Go workflow: the API contract emits lowercase addresses only.
    const { config, report } = fixture();
    expect(() => validateReport(JSON.stringify({ ...report, receiver: report.receiver.toUpperCase().replace("0X", "0x") }), config))
      .toThrow(ERRORS.reportInvalid);
  });
});

describe("Redaction", () => {
  test("node-mode capability errors never carry response or transport text", () => {
    const { config } = fixture();
    const runtime = testRuntime(config);
    HttpActionsMock.testInstance().sendRequest = () => ({ statusCode: 200, body: "!!not-base64" as string });
    const error = errorOf(() => onCron(runtime, cronPayload()));
    expect(Object.values(ERRORS)).toContain(error.message);
  });
  test("report generation and delivery capability errors are fixed", () => {
    const { config, report } = fixture();
    respondWith(report);
    evmMock().writeReport = () => {
      throw new Error("SECRET rpc http://user:pass@node");
    };
    const error = errorOf(() => onCron(testRuntime(config), cronPayload()));
    expect(error.message).toBe(ERRORS.delivery);
  });
  test("unexpected consensus failures use a fixed message", () => {
    const { config } = fixture();
    const runtime = testRuntime(config);
    runtime.runInNodeMode = (() => () => ({ result: () => { throw new Error("SECRET consensus detail"); } })) as never;
    expect(errorOf(() => onCron(runtime, cronPayload())).message).toBe(ERRORS.consensus);
  });
  test("report signing failures use a fixed message", () => {
    const { config, report } = fixture();
    const runtime = testRuntime(config);
    respondWith(report);
    runtime.report = (() => ({ result: () => { throw new Error("SECRET signer"); } })) as never;
    expect(errorOf(() => onCron(runtime, cronPayload())).message).toBe(ERRORS.generation);
  });
  test("secret lookup errors use a fixed message", () => {
    const { config } = fixture();
    const runtime = testRuntime(config);
    runtime.getSecret = (() => { throw new Error("SECRET vault detail"); }) as never;
    expect(errorOf(() => onCron(runtime, cronPayload())).message).toBe(ERRORS.credential);
  });
});

