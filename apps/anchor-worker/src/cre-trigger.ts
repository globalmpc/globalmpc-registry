import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

export interface CreCommitment {
  readonly batchId: string;
  readonly root: string;
  readonly manifestHash: string;
  readonly recordCount: number;
  readonly schemaVersion: number;
}

export interface CreTriggerConfig {
  readonly gateway: URL;
  readonly workflowId: string;
  readonly workflowEpoch: string;
  readonly chainId: number;
  readonly receiver: string;
  readonly privateKey: Hex;
}

const base64url = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

export function createCreTrigger(config: CreTriggerConfig) {
  const account = privateKeyToAccount(config.privateKey);
  const issueLookupToken = () => randomBytes(32).toString("base64url");
  async function send(batch: CreCommitment, lookupToken: string): Promise<string> {
    const id = randomUUID();
    // The JSON-RPC digest covers the keys in lexicographic order at every level.
    const body = JSON.stringify({
      id, jsonrpc: "2.0", method: "workflows.execute",
      params: {
        input: {
          batchId: batch.batchId, chainId: String(config.chainId),
          lookupToken, receiver: config.receiver.toLowerCase(), workflowEpoch: config.workflowEpoch,
        },
        workflow: { workflowID: config.workflowId },
      },
    });
    const iat = Math.floor(Date.now() / 1000);
    const signingInput = [
      base64url({ alg: "ETH", typ: "JWT" }),
      base64url({
        digest: "0x" + createHash("sha256").update(body).digest("hex"),
        iss: account.address, iat, exp: iat + 180, jti: randomUUID(),
      }),
    ].join(".");
    const signature = await account.signMessage({ message: signingInput });
    const token = signingInput + "." + Buffer.from(signature.slice(2), "hex").toString("base64url");

    let response: Response;
    try {
      response = await fetch(config.gateway, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
    } catch (error) {
      throw new CreTriggerError(error instanceof Error && error.name === "TimeoutError" ? "timeout" : "transport");
    }
    if (!response.ok) throw new CreTriggerError(`http_status:${response.status}`);
    const accepted = await response.json().catch(() => null) as {
      id?: string;
      result?: { status?: string; workflow_id?: string; workflow_execution_id?: string };
    } | null;
    const executionId = accepted?.result?.workflow_execution_id;
    if (accepted?.id !== id || accepted.result?.status !== "ACCEPTED"
      || accepted.result.workflow_id !== `0x${config.workflowId}`
      || typeof executionId !== "string" || !/^0x[0-9a-f]{64}$/.test(executionId)) {
      throw new CreTriggerError("bad_ack");
    }
    return executionId;
  }
  return { issueLookupToken, send, workflowId: config.workflowId, workflowEpoch: config.workflowEpoch };
}

export class CreTriggerError extends Error {
  constructor(readonly reason: "timeout" | "transport" | "bad_ack" | `http_status:${number}`) {
    super("CRE HTTP trigger did not acknowledge this batch");
  }
}
