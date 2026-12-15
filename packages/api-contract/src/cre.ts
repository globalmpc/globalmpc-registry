import { z } from "zod";
import { hex32, walletAddress } from "./common.js";

const positiveUint64 = z.string().regex(/^[1-9][0-9]{0,19}$/).refine(value => /^[1-9][0-9]{0,19}$/.test(value) && BigInt(value) <= 18446744073709551615n);
const baseReportRequest = z.object({
  publicKey: z.string().min(1).max(200),
  chainId: z.string().regex(/^[1-9][0-9]{0,77}$/).refine(value => /^[1-9][0-9]{0,77}$/.test(value) && BigInt(value) < (1n << 256n)),
  receiver: walletAddress.refine(value => value !== `0x${"0".repeat(40)}`, "Receiver must be nonzero"),
  ttlSeconds: positiveUint64.refine(value => /^[1-9][0-9]{0,19}$/.test(value) && BigInt(value) <= 3600n),
}).strict();

export const createCreReportRequest = z.union([
  baseReportRequest.extend({ ordered: z.literal(true), workflowEpoch: positiveUint64 }),
  baseReportRequest.extend({ ordered: z.never().optional(), workflowEpoch: z.never().optional() }),
]);

/** Flat ABI report. Transport freshness is separate from the observed Registry status. */
export const creReport = z.object({
  chainId: baseReportRequest.shape.chainId,
  receiver: baseReportRequest.shape.receiver,
  recordId: hex32,
  registryVersion: positiveUint64,
  contentHash: hex32,
  observedAt: positiveUint64.describe("Registry health observation time, as Unix seconds"),
  validUntil: positiveUint64.describe("Transport freshness deadline, not a licence or professional-approval expiry"),
  sequence: positiveUint64,
  status: z.number().int().min(1).max(5).describe("1=current observation, 2=needs re-review, 3=revoked, 4=reserved, 5=unavailable; not a readiness approval"),
}).strict();

export const creWorkspace = z.object({
  chainId: baseReportRequest.shape.chainId,
  rpcConfigured: z.boolean(),
  publication: z.object({ publicKey: z.string(), version: z.number(), status: z.string() }).nullable(),
  reports: z.array(z.object({ id: z.string().uuid(), report: creReport })),
});
export const creDelivery = z.object({
  state: z.enum(["matched", "different", "empty", "unavailable", "not_configured"]),
  checkedAt: z.string().nullable(),
  report: creReport.nullable(),
  fresh: z.boolean().nullable(),
});


export const creBatchCommitment = z.object({
  batchId: hex32,
  root: hex32,
  manifestHash: hex32,
  recordCount: z.number().int().min(1).max(0xffffffff),
  schemaVersion: z.number().int().min(1).max(0xffffffff),
}).strict();

export const creBatchLookupParams = z.object({
  batchHash: hex32,
  receiver: walletAddress,
}).strict();
