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

function retryableContention(status: number, body: string): boolean {
  try {
    const failure = JSON.parse(body);
    // Match the OpenAPI ErrorEnvelope without adding a schema runtime to WASM.
    if (!failure || typeof failure !== "object" || Array.isArray(failure)
      || typeof failure.message !== "string" || typeof failure.correlationId !== "string"
      || failure.retryable !== true) return false;
    const { details } = failure;
    if (details !== undefined && (!details || typeof details !== "object" || Array.isArray(details))) return false;
    if (Object.keys(failure).some(key => !["code", "message", "correlationId", "retryable", "details"].includes(key))) return false;
    return (
      (status === 409 && failure.code === "CONCURRENT_REQUEST") ||
      (status === 503 && failure.code === "PUBLICATION_EVIDENCE_BUSY")
    );
  } catch {
    return false;
  }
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
    // A database conflict can be retried without issuing another observation.
    if ((publication.statusCode === 409 || publication.statusCode === 503)
      && publication.body.length <= MAX_REPORT_BYTES && retryableContention(publication.statusCode, text(publication))) {
      publication = verify();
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
  let canonical: string;
  try {
    canonical = runtime.runInNodeMode(requestAnchorCommitment, consensusIdenticalAggregation<string>())(batchId, lookupToken).result();
  } catch (error) {
    throw redact(error, ERRORS.consensus);
  }
  const batch = parseAnchorCommitment(canonical, batchId);
  const observedAt = BigInt(Math.floor(runtime.now().getTime() / 1000));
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
