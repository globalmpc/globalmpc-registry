import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type postgres from "postgres";
import { keccak256, toBytes } from "viem";
import { inspectCreDelivery, receiverVersion } from "../services/cre-delivery.js";
import { z } from "zod";
import { withActor, type ActorContext } from "@mpc/db";
import { creBatchCommitment, creBatchLookupParams, createCreReportRequest, creReport } from "@mpc/api-contract";
import type { AppConfig } from "../config.js";
import { assertAuthorized, projectResource, sessionFacts } from "../plugins/authorize.js";
import { hashRequest, lookupIdempotency, matchesRequestHash, mutationHash, withIdempotency } from "../plugins/idempotency.js";
import { requireMutationContext, requireReadContext } from "./shared.js";
import { parseBody } from "./registry-drafts.js";
import { contention, reportBudget, reportDatabase, startReportBudget, type ReportBudget } from "../services/cre-request.js";
import { AppError, badRequest, conflict, notFound, unavailable } from "../errors.js";
import { recordAudit } from "../audit.js";
import { lockEvidenceLedgerPublicationInputs } from "../services/registry-publication.js";

const recordIdFor = (key: string) => keccak256(toBytes(`mpc-registry:project:${key}`));

// LF is forbidden in HTTP header values, so raw keys from other mutations cannot reserve this namespace.
function orderedKey(subjectId: string, key: string): string {
  return "\ncre-ordered:" + createHash("sha256").update(JSON.stringify([subjectId, key])).digest("hex");
}

// New reservations use only the decoded UUID. Older ones hashed the exact POST path.
function orderedHash(url: string, projectId: string, subjectId: string, body: z.infer<typeof createCreReportRequest>) {
  const canonicalPath = `/api/v1/projects/${projectId.toLowerCase()}/cre-reports`;
  const paths = new Set([`/api/v1/projects/${projectId}/cre-reports`, url.split("?")[0]!.replace(/\/[^/]+\/publication$/, "")]);
  paths.delete(canonicalPath);
  const hash = (path: string) => mutationHash("POST", path, subjectId, body);
  return { canonical: hash(canonicalPath), legacy: [...paths].map(hash) };
}

function publicationStatus(revokedAt: Date | null, status: string, historical: boolean) {
  if (revokedAt !== null || status === "revoked") return 3;
  return historical || status === "superseded" ? 2 : null;
}

// Only successful reads provide a cursor. Even failed reads may have a canonical timestamp.
type Verification = { snapshot: z.infer<typeof creReport>; blockTime: bigint | undefined; version?: bigint };

function verifySnapshotLifetime(tx: postgres.TransactionSql, verification: Verification) {
  const { observedAt, validUntil } = verification.snapshot;
  return checkLifetime(tx, "verify", BigInt(observedAt), BigInt(validUntil), verification.blockTime);
}

// Use only the reserved recovery window. A missing clock cannot turn a known terminal
// outcome into a retry. A confirmed expiration still takes priority.
async function recheckExpiry(sql: postgres.Sql, actor: ActorContext, verification: Verification) {
  const recovery = AbortSignal.timeout(500);
  try {
    await withActor(reportDatabase(sql, recovery), actor, tx => verifySnapshotLifetime(tx, verification));
  } catch (failure) {
    // Recovery only refines a rejection. SQL failures and clock regression
    // cannot prove expiry and must leave the original rejection intact.
    if (failure instanceof AppError && failure.code === "CRE_OBSERVATION_EXPIRED") throw failure;
  }
}

async function reportTransaction<T>(sql: postgres.Sql, actor: ActorContext, budget: ReportBudget,
  work: (tx: postgres.TransactionSql) => Promise<T>, options: { manual?: boolean; verification?: Verification } = {}): Promise<T> {
  try {
    return await withActor(reportDatabase(sql, budget.signal), actor, async tx => {
      const remaining = Math.floor(budget.end - performance.now());
      if (remaining <= 0) throw contention();
      const lock = Math.min(remaining, options.manual ? 2500 : 1500);
      await tx`SELECT set_config('lock_timeout', ${lock + "ms"}, true),
                      set_config('statement_timeout', ${remaining + "ms"}, true)`;
      const result = await work(tx);
      if (budget.signal.aborted || performance.now() >= budget.end) throw contention();
      return result;
    });
  } catch (error) {
    const code = (error as { code?: string })?.code;
    if (!code || !["55P03", "57014", "40P01", "40001", "CONCURRENT_REQUEST", "PUBLICATION_EVIDENCE_BUSY"].includes(code)) throw error;
    if (options.verification) await recheckExpiry(sql, actor, options.verification);
    if (code === "55P03" || code === "57014") throw contention();
    throw error;
  }
}

// Queue competing DON nodes without changing NOWAIT behavior for external evidence writers.
async function lockReportInputs(tx: postgres.TransactionSql, projectId: string, checkExpiry?: () => Promise<void>) {
  await checkExpiry?.();
  await tx`SELECT pg_advisory_xact_lock(hashtextextended('cre-project:' || ${projectId}::uuid::text, 0))`;
  // A queued verifier may have expired while waiting for another DON node.
  await checkExpiry?.();
  await lockEvidenceLedgerPublicationInputs(tx, projectId);
}

type HealthInput = { id: string; public_projection: Record<string, unknown>; lifecycle_state: string };

// Both issuance and signing evaluate the same rules under the publication barrier.
async function assessPublication(tx: postgres.TransactionSql, projectId: string, version: HealthInput,
  fixedStatus: number | null, floor: bigint) {
  // Health must use a post-lock clock too: credentials may expire while a request waits.
  const [evaluation] = await tx<{ evaluated_at: string; observed_at: string }[]>`
    WITH clock AS MATERIALIZED (SELECT clock_timestamp() AS evaluated_at)
    SELECT evaluated_at::text, floor(extract(epoch FROM evaluated_at))::bigint::text AS observed_at FROM clock
  `;
  if (!evaluation) throw new Error("Report health clock was not produced");
  if (BigInt(evaluation.observed_at) < floor) {
    throw unavailable("CRE_CLOCK_BEHIND", "Destination observation is ahead of the Registry clock");
  }
  // Historical observations still need a sequence and a fresh clock, but no live ledger reads.
  const healthFields = fixedStatus !== null
    ? tx`NULL AS overlay, false AS stale, false AS unavailable`
    : tx`core.public_evidence_ledger_current(${version.id},${evaluation.evaluated_at}::text::timestamptz) AS overlay,
      -- Intentionally broader than the Explorer's per-item overlay: ANY open signal on this
      -- version marks the whole on-chain record stale. Item scoping must never weaken the
      -- record-level status reported on chain (fail closed).
      EXISTS (SELECT 1 FROM core.evidence_stale_signals signal
        WHERE signal.project_id=${projectId}
          AND signal.target_type='registry_entry_version' AND signal.target_id=${version.id}
          AND signal.resolution='open') AS stale,
      EXISTS (
        SELECT 1 FROM core.evidence_ledger_snapshots snapshot
        CROSS JOIN LATERAL jsonb_array_elements(snapshot.snapshot->'items') item
        CROSS JOIN LATERAL jsonb_array_elements_text(item->'claimIds') claim_id
        JOIN core.claims c ON c.id::text=claim_id AND c.project_id=snapshot.project_id
        JOIN core.source_receipts receipt ON receipt.id=c.source_receipt_id AND receipt.project_id=c.project_id
        JOIN core.source_connections connection ON connection.id=receipt.connection_id
        WHERE snapshot.project_id=${projectId}
          AND snapshot.id::text=${version.public_projection["evidenceLedger"] && typeof version.public_projection["evidenceLedger"] === "object"
            ? (version.public_projection["evidenceLedger"] as Record<string, unknown>)["snapshotId"] as string : null}
          AND (connection.state <> 'active' OR (
            SELECT latest.outcome FROM core.source_observations latest
            WHERE latest.project_id=receipt.project_id
              AND latest.connection_id=receipt.connection_id
              AND latest.query_scope_hash=receipt.query_scope_hash
              AND latest.query_basis=receipt.query_basis AND latest.outcome <> 'out_of_order'
            ORDER BY latest.observation_sequence DESC LIMIT 1
          ) IN ('unavailable','no_record'))
      ) AS unavailable`;
  const [health] = await tx<{ overlay: { warnings: unknown[] } | null; stale: boolean; unavailable: boolean; previous: string }[]>`
    SELECT ${healthFields},
      COALESCE((SELECT (history.report ->> 'sequence')::numeric FROM core.cre_reports history
        WHERE history.project_id=${projectId}
        ORDER BY ((history.report ->> 'sequence')::numeric) DESC LIMIT 1),0)::text AS previous
  `;
  if (!health) throw new Error("Report observation was not produced");
  const projection = version.public_projection;
  // Live warnings cannot change the approved hash. Missing health evidence fails closed.
  const status = fixedStatus ?? (health.stale || version.lifecycle_state === "suspended"
      || projection["staleStatus"] === "stale" || (health.overlay?.warnings.length ?? 0) > 0 ? 2
    : !health.overlay || projection["staleStatus"] !== "fresh" || health.unavailable ? 5 : 1);
  return { status, observedAt: evaluation.observed_at, previous: BigInt(health.previous) };
}

function expiredSnapshot() {
  return conflict("CRE_OBSERVATION_EXPIRED", "Stored observation expired. Request a fresh observation with a new execution key.");
}

async function checkLifetime(tx: postgres.TransactionSql, phase: "issue" | "verify",
  start: bigint, end: bigint, blockTime = 0n) {
  const [clock] = await tx<{ observed_at: string }[]>`
    SELECT floor(extract(epoch FROM clock_timestamp()))::bigint::text AS observed_at
  `;
  if (!clock) throw new Error("Registry clock unavailable");
  const now = BigInt(clock.observed_at);
  if (end <= blockTime || end <= now) {
    if (phase === "verify") throw expiredSnapshot();
    throw unavailable("CRE_OBSERVATION_EXPIRED", "Observation outside its validity window");
  }
  if (start > now) throw unavailable("CRE_CLOCK_BEHIND", "Registry clock precedes the observation");
}

type Destination = Exclude<Awaited<ReturnType<typeof receiverVersion>>, { reason: string }>;

function nextSequence(previous: bigint, onChain: bigint) {
  // A caller-selected destination must not consume the remaining uint64 space for the whole project.
  if ((onChain > previous && onChain > 0x7fffffffffffffffn) || previous >= 0xffffffffffffffffn) {
    throw unavailable("CRE_SEQUENCE_OUT_OF_RANGE", "Review the destination sequence before continuing");
  }
  return (onChain > previous ? onChain : previous) + 1n;
}

async function verifyPredecessor(tx: postgres.TransactionSql, entryId: string, destination?: Destination) {
  // A single-step advance must not hide a conflicting commitment at the current cursor.
  if (destination && destination.contentHash !== null) {
    const [committed] = await tx`
      SELECT content_hash FROM core.registry_entry_versions
      WHERE entry_id=${entryId} AND version=${String(destination.version)}::numeric
        AND published_at IS NOT NULL AND status IN ('published','revoked','superseded')
      FOR SHARE`;
    if (!committed || committed.content_hash !== destination.contentHash.toLowerCase()) {
      throw unavailable("CRE_COMMITMENT_MISMATCH", "Destination does not match the approved publication");
    }
  }
}

async function selectPublication(tx: postgres.TransactionSql, projectId: string, publicKey: string, destination?: Destination) {
  const cursor = destination?.version;
  const ceiling = cursor === undefined ? tx`` : tx`AND v.version <= ${String(cursor + 1n)}::numeric`;
  const [version] = await tx<{
    id: string; version: number; status: string; content_hash: string; latest: number;
    entry_id: string; revoked_at: Date | null;
    public_projection: Record<string, unknown>; lifecycle_state: string;
  }[]>`
    SELECT v.id,v.entry_id,v.version,v.status,v.revoked_at,v.content_hash,v.public_projection,p.lifecycle_state,
      (SELECT max(newer.version) FROM core.registry_entry_versions newer
        WHERE newer.entry_id=e.id AND newer.published_at IS NOT NULL) AS latest
    FROM core.registry_entries e JOIN core.registry_entry_versions v ON v.entry_id=e.id
    JOIN core.projects p ON p.id=e.subject_id
    WHERE e.subject_id=${projectId}
      AND e.registry_type='project' AND e.public_key=${publicKey}
      AND v.status IN ('published','revoked','superseded') AND v.published_at IS NOT NULL
      ${ceiling}
    ORDER BY v.version DESC LIMIT 1 FOR SHARE OF v,p
  `;
  if (cursor !== undefined && (!version || BigInt(version.version) < cursor ||
    (version.latest > version.version && BigInt(version.version) !== cursor + 1n))) {
    throw unavailable("CRE_PUBLICATION_GAP", "The next approved publication is unavailable");
  }
  if (!version) throw notFound("Published project record not found");
  await verifyPredecessor(tx, version.entry_id, destination);
  const fixedStatus = publicationStatus(version.revoked_at, version.status, version.version < version.latest);
  if (destination?.status === 3 && BigInt(version.version) === cursor && fixedStatus !== 3) {
    throw unavailable("CRE_REVOCATION_MISMATCH", "Destination has already revoked this publication");
  }
  return { version, fixedStatus };
}

/** An authenticated observation of approved public content, never an approval command. */
export async function registerCreReportRoutes(app: FastifyInstance, sql: postgres.Sql, config: AppConfig): Promise<void> {
  app.get("/api/v1/public/cre-batches/:batchHash/:receiver", async (request, reply) => {
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.authorization ?? "")?.[1];
    if (!token) throw notFound("No eligible Registry batch");
    const lookupHash = createHash("sha256").update(token).digest("hex");
    const { batchHash, receiver } = parseBody(creBatchLookupParams, request.params);
    const [batch] = await sql`SELECT * FROM chain.cre_batch_commitment(
      ${batchHash}, ${config.anchorChainId}, ${receiver}, ${lookupHash}
    )`;
    if (!batch) throw notFound("No eligible Registry batch");
    reply.header("cache-control", "no-store");
    return creBatchCommitment.parse({ ...batch, schemaVersion: Number(batch.schemaVersion) });
  });

  app.get<{ Params: { projectId: string } }>("/api/v1/projects/:projectId/cre-reports", async request => {
    const { session, actor } = requireReadContext(request);
    const { projectId } = parseBody(z.object({ projectId: z.string().guid() }), request.params);
    assertAuthorized(session, "cre.report", projectResource(projectId.toLowerCase()), sessionFacts(session));
    return withActor(sql, actor, async tx => {
      const [project] = await tx`SELECT id FROM core.projects WHERE id=${projectId}`;
      if (!project) throw notFound("Project not found");
      const [publication] = await tx<{ publicKey: string; version: number; status: string }[]>`
        SELECT e.public_key AS "publicKey", v.version, v.status
        FROM core.registry_entries e JOIN core.registry_entry_versions v ON v.entry_id=e.id
        WHERE e.subject_id=${projectId} AND e.registry_type='project'
          AND v.published_at IS NOT NULL AND v.status IN ('published','revoked','superseded')
        ORDER BY v.version DESC LIMIT 1`;
      const reports = await tx<{ id: string; report: unknown }[]>`
        SELECT id, report FROM core.cre_reports WHERE project_id=${projectId}
        ORDER BY (report ->> 'sequence')::numeric DESC LIMIT 20`;
      return { chainId: String(config.creChainId), rpcConfigured: config.creChainRpcUrl !== null,
        publication: publication ?? null, reports: reports.map(row => ({ id: row.id, report: creReport.parse(row.report) })) };
    });
  });
  app.get<{ Params: { projectId: string; reportId: string } }>("/api/v1/projects/:projectId/cre-reports/:reportId/delivery", async request => {
    const { session, actor } = requireReadContext(request);
    const { projectId, reportId } = parseBody(z.object({ projectId: z.string().guid(), reportId: z.string().guid() }), request.params);
    assertAuthorized(session, "cre.report", projectResource(projectId.toLowerCase()), sessionFacts(session));
    const report = await withActor(sql, actor, async tx => {
      const [row] = await tx`SELECT report FROM core.cre_reports WHERE project_id=${projectId} AND id=${reportId}`;
      if (!row) throw notFound("Report not found");
      return creReport.parse(row.report);
    });
    return inspectCreDelivery(config, report);
  });
  app.get("/api/v1/projects/:projectId/cre-reports/:sequence/publication", { onRequest: startReportBudget }, async (request, reply) => {
    const { session, actor } = requireReadContext(request);
    const { projectId, sequence } = parseBody(z.object({ projectId: z.string().guid(), sequence: creReport.shape.sequence }), request.params);
    assertAuthorized(session, "cre.report", projectResource(projectId.toLowerCase()), sessionFacts(session));
    const key = request.headers["idempotency-key"];
    if (typeof key !== "string" || key.length < 16) throw badRequest("IDEMPOTENCY_KEY_REQUIRED", "Supply the ordered observation key");
    reply.header("cache-control", "no-store");
    const budget = reportBudget(request);
    const approved = (verification?: Verification) => reportTransaction(sql, actor, budget, async tx => {
      const cursor = verification?.version;
      if (verification) {
        const check = () => verifySnapshotLifetime(tx, verification);
        if (cursor === undefined) await check();
        else await lockReportInputs(tx, projectId, check);
      }
      const [row] = await tx`
        SELECT v.id, v.public_projection, p.lifecycle_state, r.report, k.request_hash, e.public_key, v.version, v.content_hash, v.status, v.revoked_at,
          (SELECT content_hash FROM core.registry_entry_versions committed
            WHERE committed.entry_id=e.id AND committed.version=${String(cursor ?? 0n)}::numeric
              AND committed.published_at IS NOT NULL AND committed.status IN ('published','revoked','superseded')) AS commitment,
          EXISTS (SELECT 1 FROM core.registry_entry_versions newer WHERE newer.entry_id=e.id
            AND newer.published_at IS NOT NULL AND newer.version>v.version) AS historical
        FROM core.cre_reports r JOIN core.registry_entry_versions v ON v.id=r.registry_version_id
        JOIN core.projects p ON p.id=r.project_id
        JOIN core.idempotency_keys k ON k.key=${orderedKey(session.subjectId, key)} AND k.response_snapshot=r.report
        JOIN core.registry_entries e ON e.id=v.entry_id
        WHERE r.project_id=${projectId} AND e.subject_id=r.project_id AND e.registry_type='project'
          AND r.report->>'sequence'=${sequence} AND v.published_at IS NOT NULL
          AND v.status IN ('published','superseded','revoked')
          ${cursor === undefined ? tx`` : tx`FOR SHARE OF v,p`}`;
      if (!row) throw notFound("Approved publication not found");
      const report = creReport.parse(row.report);
      // An authenticated snapshot cannot be reused after expiry, even if publication status changed.
      const verifyLifetime = () => checkLifetime(tx, "verify", BigInt(report.observedAt), BigInt(report.validUntil), verification?.blockTime);
      await verifyLifetime();
      const requiredStatus = publicationStatus(row.revoked_at, row.status, row.historical);
      if (report.chainId !== String(config.creChainId) || report.recordId !== recordIdFor(row.public_key) || report.registryVersion !== String(row.version)
        || report.contentHash !== row.content_hash || (requiredStatus !== null && report.status !== requiredStatus)
        || (requiredStatus === null && report.status === 3)) throw notFound("Publication no longer matches observation");
      if (cursor !== undefined) {
        const current = await assessPublication(tx, projectId, {
          id: row.id, public_projection: row.public_projection, lifecycle_state: row.lifecycle_state,
        }, requiredStatus, 0n);
        await verifyLifetime();
        if (current.status !== report.status) throw notFound("Publication health changed since observation");
      }
      return { report, commitment: row.commitment as string | null, publicKey: row.public_key as string, requestHash: row.request_hash as string };
    }, verification ? { verification } : {});
    const { report, publicKey, requestHash } = await approved();
    // Recheck after the POST, including when a retry returned a committed snapshot.
    const ttl = BigInt(report.validUntil) - BigInt(report.observedAt);
    const live = await receiverVersion(config, report.receiver as `0x${string}`, report.recordId as `0x${string}`, ttl, budget.signal);
    // Canonical expiry is final even if the pool cannot supply a second connection.
    if (live.blockTime !== undefined && BigInt(report.validUntil) <= live.blockTime) throw expiredSnapshot();
    const verification = { snapshot: report, blockTime: live.blockTime };
    if ("reason" in live) {
      await approved(verification);
      throw unavailable("CRE_RECEIVER_UNAVAILABLE", "Cannot verify the destination", { reason: live.reason });
    }
    const ordered = createCreReportRequest.parse({
      publicKey, chainId: report.chainId, receiver: report.receiver, ttlSeconds: String(ttl),
      ordered: true, workflowEpoch: String(live.epoch),
    });
    const expected = orderedHash(request.url, projectId, session.subjectId, ordered);
    const bound = matchesRequestHash(requestHash, expected);
    // Known terminal ordering failures do not need the publication barrier.
    const version = BigInt(report.registryVersion);
    const overtaken = BigInt(report.observedAt) < live.observedAt || BigInt(report.sequence) <= live.sequence
      || version < live.version || (version === live.version && live.status === 3 && report.status !== 3);
    if (!bound || overtaken) {
      await recheckExpiry(sql, actor, verification);
      if (!bound) throw notFound("Approved publication not found");
      throw conflict("CRE_DESTINATION_CHANGED", "Observation overtaken. Request a fresh observation with a new execution key.");
    }
    // Recheck the binding and approved publication under the barrier before returning data.
    const current = await approved({ ...verification, version: live.version });
    if (current.publicKey !== publicKey || !matchesRequestHash(current.requestHash, expected)) {
      throw notFound("Approved publication not found");
    }
    if (live.contentHash !== null && current.commitment !== live.contentHash.toLowerCase()) {
      throw unavailable("CRE_COMMITMENT_MISMATCH", "Destination does not match the approved publication");
    }
    if (version > live.version + 1n) {
      throw unavailable("CRE_PUBLICATION_GAP", "Destination still needs an earlier publication");
    }
    if (version === live.version && report.contentHash !== live.contentHash?.toLowerCase()) {
      throw unavailable("CRE_COMMITMENT_MISMATCH", "Destination does not match the approved publication");
    }
    return report;
  });
  app.post<{ Params: { projectId: string } }>("/api/v1/projects/:projectId/cre-reports", { onRequest: startReportBudget }, async request => {
    const { session, actor, idempotencyKey: key } = requireMutationContext(request);
    parseBody(z.object({projectId: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)}), request.params);
    const effectiveRole = assertAuthorized(session, "cre.report", projectResource(request.params.projectId.toLowerCase()), sessionFacts(session));
    const body = parseBody(createCreReportRequest, request.body);
    if (body.chainId !== String(config.creChainId)) throw badRequest("REQUEST_INVALID", "Report chain must match the configured chain");
    const recordId = recordIdFor(body.publicKey);
    const budget = reportBudget(request);
    const idempotencyKey = body.ordered ? orderedKey(session.subjectId, key) : key;
    const requestHash = body.ordered ? orderedHash(request.url, request.params.projectId, session.subjectId, body) : hashRequest(request);
    if (body.ordered) {
      // A committed observation needs no RPC. Release the read transaction before calling out.
      const previous = await reportTransaction(sql, actor, budget, async tx => {
        const replay = await lookupIdempotency<z.infer<typeof creReport>>(tx, idempotencyKey, requestHash);
        if (replay) return replay;
        // Confirm eligibility before spending RPC resources. Recheck under the publication lock below.
        const [published] = await tx`
          SELECT 1 FROM core.registry_entries e JOIN core.registry_entry_versions v ON v.entry_id=e.id
          WHERE e.subject_id=${request.params.projectId} AND e.registry_type='project' AND e.public_key=${body.publicKey}
            AND v.published_at IS NOT NULL AND v.status IN ('published','revoked','superseded')
          LIMIT 1`;
        if (!published) throw notFound("Published project record not found");
        return null;
      });
      if (previous) return previous.replay;
    }
    const destination = body.ordered ? await receiverVersion(config, body.receiver as `0x${string}`, recordId, BigInt(body.ttlSeconds), budget.signal) : undefined;
    return reportTransaction(sql, actor, budget, async tx => {
      // DON nodes may issue this exact request concurrently. Serialize reservations before
      // the standard idempotency helper reads/inserts, then take the project barrier.
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${'cre-report-key:' + idempotencyKey},0))`;
      let issued = false;
      const result = await withIdempotency(tx, idempotencyKey, requestHash, async () => {
        // The same barrier used by publication prevents reporting a mixed evidence basis.
        const [project] = await tx`SELECT id FROM core.projects WHERE id=${request.params.projectId}`;
        if (!project) throw notFound("Published project record not found");
        await lockReportInputs(tx, request.params.projectId);
        if (destination && "reason" in destination) {
          const details = { reason: destination.reason };
          request.log.warn(details, "CRE receiver version unavailable");
          throw unavailable("CRE_RECEIVER_UNAVAILABLE", "Cannot determine the destination version", details);
        }
        if (destination && String(destination.epoch) !== body.workflowEpoch) {
          throw unavailable("CRE_EPOCH_MISMATCH", "Workflow epoch does not match the destination");
        }
        const { version, fixedStatus } = await selectPublication(tx, request.params.projectId, body.publicKey, destination);
        const { status, observedAt, previous } = await assessPublication(tx, request.params.projectId, version,
          fixedStatus, destination?.observedAt ?? 0n);
        const sequence = nextSequence(previous, destination?.sequence ?? 0n);
        const validUntil = BigInt(observedAt) + BigInt(body.ttlSeconds);
        await checkLifetime(tx, "issue", BigInt(observedAt), validUntil, destination?.blockTime);
        const report = creReport.parse({ chainId: body.chainId, receiver: body.receiver,
          recordId, registryVersion: String(version.version),
          contentHash: version.content_hash, observedAt,
          validUntil: String(validUntil), sequence: String(sequence), status });
        const [stored] = await tx<{ id: string; report: typeof report }[]>`
          INSERT INTO core.cre_reports(project_id,registry_version_id,report)
          VALUES(${request.params.projectId},${version.id},${tx.json(report)}) RETURNING id,report
        `;
        await recordAudit(tx, { effectiveRole, projectId: request.params.projectId, session,
          command: "cre_report.observed", resourceType: "cre_report", resourceId: stored!.id,
          correlationId: request.context.correlationId, requestIp: request.clientIp,
          detail: { recordId: report.recordId, sequence: report.sequence, status: report.status } });
        // PostgreSQL JSONB canonicalizes key order; use it for the initial response too,
        // so concurrent consensus nodes receive identical bytes on initial/replay paths.
        issued = true;
        return stored!.report;
      });
      // Include persistence and snapshot writes in the deadline without expiring immutable replays.
      if (issued) await checkLifetime(tx, "issue", BigInt(result.observedAt), BigInt(result.validUntil));
      return result;
    }, { manual: !body.ordered });
  });
}
