import { creVerificationError } from "@mpc/api-contract/cre";
import {
  bytesToBase64, bytesToHex, consensusIdenticalAggregation, cre, hexToBase64, ok, text, TxStatus,
  type CronPayload, type HTTPPayload, type NodeRuntime, type Runtime,
} from "@chainlink/cre-sdk";
import {
  chainSelector, ERRORS, HTTP_TIMEOUT, MAX_REPORT_BYTES, WorkflowError, canonicalReport, encodeAnchorCommitment, parseAnchorInput, parseAnchorCommitment, encodeReceiverReport, executionKey,
  goJson, redact, reportRequestBody, scheduledTime, validateConfig, validateReport, type Config,
} from "./protocol.js";

const tokenPattern = /^[A-Za-z0-9._~-]+$/;
// EVM_PB.ReceiverContractExecutionStatus.SUCCESS; the SDK root only re-exports TxStatus.
const RECEIVER_EXECUTION_SUCCESS = 0;

function verificationRetryDelay(status: number, body: string): number | undefined {
  try {
    const failure = creVerificationError.parse(JSON.parse(body));
    if (!failure.retryable) return undefined;
    if (status === 409 && failure.code === "CONCURRENT_REQUEST") return 0;
    if (status === 503 && failure.code === "PUBLICATION_EVIDENCE_BUSY") return 0;
    if (status === 503 && failure.code === "CRE_CLOCK_BEHIND") return 1000;
  } catch {
    return undefined;
  }
}

function waitForDestination(runtime: NodeRuntime<Config>, delay: number) {
  // The pinned CRE SDK exposes host sleep on its node implementation but not
  // the public NodeRuntime interface. Never busy-wait or sign on host failure.
  if (!("sleep" in runtime) || typeof runtime.sleep !== "function") throw new WorkflowError(ERRORS.request);
  runtime.sleep(delay);
}

/**
 * Node-mode observation. Every failure becomes a fixed message: the SDK forwards a thrown
 * message to consensus, and capability errors can carry transport detail or credentials.
 */
export function requestRegistryReport(nodeRuntime: NodeRuntime<Config>, token: string, key: string): string {
  try {
    const config = nodeRuntime.config;
    const body = new TextEncoder().encode(goJson(reportRequestBody(config)));
    let response;
    try {
      response = new cre.capabilities.HTTPClient().sendRequest(nodeRuntime, {
        url: config.reportUrl,
        method: "POST",
        body: bytesToBase64(body),
        multiHeaders: {
          Authorization: { values: [`Bearer ${token}`] },
          "Content-Type": { values: ["application/json"] },
          "Idempotency-Key": { values: [key] },
        },
        timeout: HTTP_TIMEOUT,
        cacheSettings: { store: false },
      }).result();
    } catch {
      throw new WorkflowError(ERRORS.request);
    }
    // Neither the status text nor the body of a failed response is reflected anywhere.
    if (!ok(response)) throw new WorkflowError(ERRORS.request);
    if (response.body.length > MAX_REPORT_BYTES) throw new WorkflowError(ERRORS.responseSize);
    const report = validateReport(text(response), config);
    // Re-read the publication after persistence, including on an idempotent replay.
    const verify = () => new cre.capabilities.HTTPClient().sendRequest(nodeRuntime, {
      url: `${config.reportUrl}/${report.sequence}/publication`,
      method: "GET",
      multiHeaders: { Authorization: { values: [`Bearer ${token}`] }, "Idempotency-Key": { values: [key] } },
      timeout: HTTP_TIMEOUT,
      cacheSettings: { store: false },
    }).result();
    let publication = verify();
    // Share one retry across contention and clock lag. Never repeat the POST.
    if ((publication.statusCode === 409 || publication.statusCode === 503) && publication.body.length <= MAX_REPORT_BYTES) {
      const delay = verificationRetryDelay(publication.statusCode, text(publication));
      if (delay !== undefined) {
        if (delay > 0) waitForDestination(nodeRuntime, delay);
        publication = verify();
      }
    }
    if (!ok(publication) || publication.body.length > MAX_REPORT_BYTES) throw new WorkflowError(ERRORS.request);
    const canonical = canonicalReport(report);
    if (canonicalReport(validateReport(text(publication), config)) !== canonical) throw new WorkflowError(ERRORS.content);
    return canonical;
  } catch (error) {
    throw redact(error, ERRORS.request);
  }
}

export function onCron(runtime: Runtime<Config>, payload: CronPayload | undefined): string {
  const config = validateConfig(runtime.config);
  const { seconds, nanos } = scheduledTime(payload?.scheduledExecutionTime);
  const key = executionKey(config, seconds, nanos);
  // The credential is fetched in DON mode before any request, so a missing secret makes no call.
  let token: string;
  try {
    token = runtime.getSecret({ id: "REGISTRY_BEARER_TOKEN" }).result().value;
  } catch {
    throw new WorkflowError(ERRORS.credential);
  }
  if (!tokenPattern.test(token)) throw new WorkflowError(ERRORS.credential);

  // Exact agreement on canonical validated JSON precedes any signing.
  let canonical: string;
  try {
    canonical = runtime.runInNodeMode(requestRegistryReport, consensusIdenticalAggregation<string>())(token, key).result();
  } catch (error) {
    throw redact(error, ERRORS.consensus);
  }
  const report = validateReport(canonical, config);
  // Publication verification and consensus consume the original observation lifetime.
  const now = BigInt(Math.floor(runtime.now().getTime() / 1000));
  if (now < BigInt(report.observedAt) || now >= BigInt(report.validUntil)) throw new WorkflowError(ERRORS.lifetime);
  return deliver(runtime, config, encodeReceiverReport(report, config.workflowEpoch ?? "1"));
}

function requestAnchorCommitment(nodeRuntime: NodeRuntime<Config>, batchId: string, lookupToken: string): string {
  const { batchLookupUrl, receiver } = nodeRuntime.config;
  try {
    const result = new cre.capabilities.HTTPClient().sendRequest(nodeRuntime, {
      url: `${batchLookupUrl}/${batchId}/${receiver.toLowerCase()}`,
      method: "GET",
      multiHeaders: { Authorization: { values: [`Bearer ${lookupToken}`] } },
      timeout: HTTP_TIMEOUT,
      cacheSettings: { store: false },
    }).result();
    if (!ok(result) || result.body.length > MAX_REPORT_BYTES) throw new WorkflowError(ERRORS.request);
    return JSON.stringify(parseAnchorCommitment(text(result), batchId));
  } catch (error) {
    throw redact(error, ERRORS.request);
  }
}

export function onAnchor(runtime: Runtime<Config>, payload: HTTPPayload | undefined): string {
  const config = validateConfig(runtime.config);
  const { batchId, lookupToken } = parseAnchorInput(payload?.input, config);
  // Lookup and consensus consume the report lifetime reserved by the worker.
  const observedAt = BigInt(Math.floor(runtime.now().getTime() / 1000));
  let canonical: string;
  try {
    canonical = runtime.runInNodeMode(requestAnchorCommitment, consensusIdenticalAggregation<string>())(batchId, lookupToken).result();
  } catch (error) {
    throw redact(error, ERRORS.consensus);
  }
  const batch = parseAnchorCommitment(canonical, batchId);
  const now = BigInt(Math.floor(runtime.now().getTime() / 1000));
  if (now < observedAt || now >= observedAt + BigInt(config.ttlSeconds)) throw new WorkflowError(ERRORS.lifetime);
  return deliver(runtime, config, encodeAnchorCommitment(batch, config, observedAt));
}

function deliver(runtime: Runtime<Config>, config: Config, encoded: `0x${string}`): string {

  let signed;
  try {
    signed = runtime.report({ encodedPayload: hexToBase64(encoded), encoderName: "evm", signingAlgo: "ecdsa", hashingAlgo: "keccak256" }).result();
  } catch {
    throw new WorkflowError(ERRORS.generation);
  }
  let result;
  try {
    result = new cre.capabilities.EVMClient(chainSelector(config)).writeReport(runtime, {
      receiver: config.receiver, report: signed, gasConfig: { gasLimit: config.gasLimit },
    }).result();
  } catch {
    throw new WorkflowError(ERRORS.delivery);
  }
  // Forwarder success alone is insufficient: the receiver must also have executed.
  if (result.txStatus !== TxStatus.SUCCESS || result.receiverContractExecutionStatus !== RECEIVER_EXECUTION_SUCCESS
    || result.txHash?.length !== 32) {
    throw new WorkflowError(ERRORS.delivery);
  }
  runtime.log("Registry status report delivered");
  return bytesToHex(result.txHash);
}

export function initWorkflow(input: Config) {
  const config = validateConfig(input);
  const cron = config.schedule
    ? [cre.handler(new cre.capabilities.CronCapability().trigger({ schedule: config.schedule }), onCron)]
    : [];
  if (!config.anchorTriggerSigner) return cron;
  const trigger = new cre.capabilities.HTTPCapability().trigger({
    authorizedKeys: [{ type: "KEY_TYPE_ECDSA_EVM", publicKey: config.anchorTriggerSigner }],
  });
  return [...cron, cre.handler(trigger, onAnchor)];
}
