import { createHash, randomUUID } from "node:crypto";
import postgres from "postgres";
import type { FastifyInstance } from "fastify";
import { beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import { toFunctionSelector, toHex, encodeAbiParameters, parseAbiParameters, keccak256, toBytes } from "viem";
import { withActor } from "@mpc/db";
import { mutationHash } from "../src/plugins/idempotency.js";
import { reportDatabase } from "../src/services/cre-request.js";
import { buildServer } from "../src/server.js";
import { loadConfig } from "../src/config.js";
import { createServiceSubject } from "../src/service-tokens.js";
import { issueTestServiceToken, setupFixture, signIn, testEnv, idempotencyKey, type TestFixture } from "./helpers/db.js";
import { publishProject, projectProjection, projectKeyOf } from "./helpers/registry.js";

/** Delay the actual health function in this isolated test DB; always restore its original OID. */
async function delayedHealth<T>(sql: TestFixture["sql"], delaySql: string, run: () => Promise<T>): Promise<T> {
  await sql`ALTER FUNCTION core.public_evidence_ledger_current(UUID,TIMESTAMPTZ) RENAME TO public_evidence_ledger_clock_test_original`;
  try {
    await sql.unsafe(`CREATE FUNCTION core.public_evidence_ledger_current(p_version UUID,p_evaluated_at TIMESTAMPTZ)
      RETURNS JSONB LANGUAGE plpgsql STABLE STRICT SECURITY DEFINER SET search_path=pg_catalog AS $$
      BEGIN ${delaySql}; RETURN core.public_evidence_ledger_clock_test_original(p_version,p_evaluated_at); END $$`);
    await sql`REVOKE ALL ON FUNCTION core.public_evidence_ledger_current(UUID,TIMESTAMPTZ) FROM PUBLIC`;
    await sql`GRANT EXECUTE ON FUNCTION core.public_evidence_ledger_current(UUID,TIMESTAMPTZ) TO mpc_app`;
    return await run();
  } finally {
    await sql`DROP FUNCTION IF EXISTS core.public_evidence_ledger_current(UUID,TIMESTAMPTZ)`;
    await sql`ALTER FUNCTION core.public_evidence_ledger_clock_test_original(UUID,TIMESTAMPTZ) RENAME TO public_evidence_ledger_current`;
  }
}

/** Substitute only report clock expressions; all health, locking, RLS and writes remain real SQL.
 * Explicit phases avoid making a one-second TTL depend on the CI machine's wall-second phase.
 */
function reportClock(sql: TestFixture["appSql"], sample: () => string, finish: () => string, onFinalScope?: () => void): TestFixture["appSql"] {
  return new Proxy(sql, {
    get(target, property, receiver) {
      if (property !== "begin") return Reflect.get(target, property, receiver);
      return (run: (tx: postgres.TransactionSql) => Promise<unknown>) => target.begin(tx => run(new Proxy(tx, {
        apply(query, thisArg, args: unknown[]) {
          const template = args[0] as TemplateStringsArray;
          const text = Array.isArray(template) ? template.join("") : "";
          if (text.includes("SELECT id FROM core.cre_reports WHERE id=")) onFinalScope?.();
          if (text.includes("WITH clock AS MATERIALIZED (SELECT clock_timestamp() AS evaluated_at)")) {
            const evaluatedAt = sample();
            return tx`SELECT ${evaluatedAt}::timestamptz::text AS evaluated_at,
              floor(extract(epoch FROM ${evaluatedAt}::timestamptz))::bigint::text AS observed_at`;
          }
          if (text.includes("AS registry_us")) {
            return tx`SELECT (extract(epoch FROM ${finish()}::timestamptz) * 1000000)::bigint::text AS registry_us`;
          }
          return Reflect.apply(query, thisArg, args);
        },
      })));
    },
  });
}

const describeDb = process.env["DATABASE_URL"] ? describe : describe.skip;
describeDb("destination-bound CRE report observations", () => {
  let fx: TestFixture; let app: FastifyInstance; let token: string; let other: string; let publisher: string; let scoped: string;
  let publicKey: string; let versionId: string;
  const receiver = `0x${"12".repeat(20)}`;
  beforeAll(async () => {
    fx = await setupFixture(); app = await buildServer(loadConfig(testEnv()), fx.appSql);
    token = await signIn(app, fx.operatorA); other = await signIn(app, fx.operatorB);
    publisher = await signIn(app, fx.disclosureApproverA); scoped = await signIn(app, fx.scopedStewardA);
    publicKey = await projectKeyOf(fx.sql, fx.projectA);
    const published = await publishProject(app, fx.sql, { drafter: token, publisher }, fx.projectA);
    expect(published.statusCode, published.body).toBe(200); versionId = published.json().id;
  });
  afterAll(async () => { await app.close(); await fx.close(); });
  const report = (payload: Record<string, unknown> = {}, auth = token, projectId = fx.projectA, key = idempotencyKey()) => app.inject({
    method: "POST", url: `/api/v1/projects/${projectId}/cre-reports`,
    headers: { authorization: `Bearer ${auth}`, "idempotency-key": key },
    payload: { publicKey, chainId: String(loadConfig(testEnv()).chainId), receiver, ttlSeconds: "300", ...payload },
  });

  it("returns only reserved public commitment fields for the exact Receiver", async () => {
    const batchRowId = randomUUID();
    const txId = randomUUID();
    const batchId = `0x${"a1".repeat(32)}`;
    const root = `0x${"b2".repeat(32)}`;
    const manifestHash = `0x${"c3".repeat(32)}`;
    await fx.sql`
      INSERT INTO chain.anchor_batches (id, project_id, batch_id, merkle_root, manifest_hash,
        manifest_object_key, schema_version, record_count)
      VALUES (${batchRowId}, ${fx.projectA}, ${batchId}, ${root}, ${manifestHash}, 'private-fixture-key', '1', 2)
    `;
    await fx.sql`
      INSERT INTO chain.transactions (id, batch_id, intent_key, chain_id, state)
      VALUES (${txId}, ${batchRowId}, ${`anchor:${batchId}`}, ${loadConfig(testEnv()).anchorChainId}, 'created')
    `;
    const token = "t".repeat(43);
    const lookupHash = createHash("sha256").update(token).digest("hex");
    const lookup = (address = receiver, credential: string | null = token) => app.inject({
      method: "GET", url: `/api/v1/public/cre-batches/${batchId}/${address}`,
      headers: credential ? { authorization: `Bearer ${credential}` } : {},
    });
    expect((await lookup()).statusCode).toBe(404);
    await fx.sql`
      UPDATE chain.transactions SET attempts=1, contract_address=${receiver},
        retry_after=now() - interval '1 minute', cre_lookup_until=now() + interval '10 minutes',
        cre_lookup_hash=${lookupHash} WHERE id=${txId}
    `;
    expect((await lookup(receiver, null)).statusCode).toBe(404);
    expect((await lookup(receiver, "z".repeat(43))).statusCode).toBe(404);
    const reserved = await lookup();
    expect(reserved.statusCode, reserved.body).toBe(200);
    expect(reserved.headers["cache-control"]).toBe("no-store");
    expect(reserved.json()).toEqual({ batchId, root, manifestHash, recordCount: 2, schemaVersion: 1 });
    expect((await lookup(`0x${"34".repeat(20)}`)).statusCode).toBe(404);
    const nextId = randomUUID();
    await fx.sql`INSERT INTO chain.transactions (id, batch_id, intent_key, chain_id, state, created_at)
      SELECT ${nextId}, batch_id, ${randomUUID()}, 56, 'failed', created_at + interval '1 second'
      FROM chain.transactions WHERE id = ${txId}`;
    expect((await lookup()).statusCode).toBe(404);
    await fx.sql`DELETE FROM chain.transactions WHERE id = ${nextId}`;
    expect((await lookup()).statusCode).toBe(200);
    await fx.sql`UPDATE chain.transactions SET cre_lookup_until=now() - interval '1 second' WHERE id=${txId}`;
    expect((await lookup()).statusCode).toBe(404);
  });

  it("uses a separate CRE97 destination without changing the project's anchor chain", async () => {
    const separate = await buildServer(loadConfig({ ...testEnv(), CRE_CHAIN_ID: "97", CRE_CHAIN_RPC_URL: "https://cre-rpc.example" }), fx.appSql);
    try {
      const workspace = await separate.inject({ method: "GET", url: `/api/v1/projects/${fx.projectA}/cre-reports`, headers: { authorization: `Bearer ${token}` } });
      expect(workspace.statusCode).toBe(200); expect(workspace.json()).toMatchObject({ chainId: "97", rpcConfigured: true });
      const create = (chainId: string) => separate.inject({ method: "POST", url: `/api/v1/projects/${fx.projectA}/cre-reports`,
        headers: { authorization: `Bearer ${token}`, "idempotency-key": idempotencyKey() }, payload: { publicKey, chainId, receiver, ttlSeconds: "300" } });
      const accepted = await create("97");
      expect(accepted.statusCode, accepted.body).toBe(200); expect(accepted.json().chainId).toBe("97");
      expect((await create(String(loadConfig(testEnv()).chainId))).statusCode).toBe(400);
      // Another company's administrator: outside its project reach.
      const foreign = await separate.inject({ method: "GET", url: `/api/v1/projects/${fx.projectA}/cre-reports`, headers: { authorization: `Bearer ${other}` } });
      expect(foreign.statusCode).toBe(403);
    } finally { await separate.close(); }
  });

  it("exposes published prerequisites and bounded history only to this project's authorized actors", async () => {
    await report();
    const get = (project: string, auth?: string, suffix = "") => app.inject({ method: "GET",
      url: `/api/v1/projects/${project}/cre-reports${suffix}`, headers: auth ? { authorization: `Bearer ${auth}` } : {} });
    const response = await get(fx.projectA, token);
    expect(response.statusCode, response.body).toBe(200);
    const workspace = response.json();
    expect(workspace.chainId).toBe(String(loadConfig(testEnv()).chainId));
    expect(workspace.publication.publicKey).toBe(publicKey);
    expect(workspace.reports.length).toBeGreaterThan(0);
    expect(workspace.reports.length).toBeLessThanOrEqual(20);
    const reportId = workspace.reports[0].id;
    expect((await get(fx.projectA)).statusCode).toBe(401);
    expect((await get(fx.projectA, other)).statusCode).toBe(403);
    expect((await get(fx.otherProjectA, scoped)).statusCode).toBe(403);
    expect((await get(fx.projectA, other, `/${reportId}/delivery`)).statusCode).toBe(403);
    expect((await get(fx.otherProjectA, token, `/${reportId}/delivery`)).statusCode).toBe(404);
    const check = await get(fx.projectA, token, `/${reportId}/delivery`);
    expect(check.statusCode, check.body).toBe(200);
    expect(check.json().state).toBe("not_configured");
    expect((await get(fx.projectA, token, "/not-an-id/delivery")).statusCode).toBe(400);
  });

  it("accepts PostgreSQL UUIDs without RFC bits on both read routes", async () => {
    for (const projectId of ["aaaaaaaa-0000-0000-0000-000000000001", "AAAAAAAA-0000-0000-0000-000000000001"]) {
      for (const suffix of ["", "/aaaaaaaa-0000-0000-0000-000000000002/delivery"]) {
        const response = await app.inject({ method: "GET",
          url: `/api/v1/projects/${projectId}/cre-reports${suffix}`,
          headers: { authorization: `Bearer ${token}` } });
        // Valid IDs reach actor-scoped lookup; these absent records are not input errors.
        expect(response.statusCode, response.body).toBe(404);
      }
    }
    for (const suffix of ["", "/aaaaaaaa-0000-0000-0000-000000000002/delivery"]) {
      const response = await app.inject({ method: "GET",
        url: `/api/v1/projects/not-an-id/cre-reports${suffix}`,
        headers: { authorization: `Bearer ${token}` } });
      expect(response.statusCode, response.body).toBe(400);
    }
  });

  it("persists only public ABI fields and fails closed without an approved ledger", async () => {
    const response = await report(); expect(response.statusCode, response.body).toBe(200);
    const body = response.json();
    expect(body.status).toBe(5);
    expect(body.recordId).toBe(keccak256(toBytes(`mpc-registry:project:${publicKey}`)));
    expect(body.receiver).toBe(receiver);
    expect(BigInt(body.validUntil) - BigInt(body.observedAt)).toBe(300n);
    expect(Object.keys(body).sort()).toEqual(["chainId", "receiver", "recordId", "registryVersion", "contentHash", "observedAt", "validUntil", "sequence", "status"].sort());
    const [stored] = await fx.sql`SELECT report FROM core.cre_reports WHERE project_id=${fx.projectA} AND report ->> 'sequence'=${body.sequence}`;
    expect(stored!.report).toEqual(body);
    const [audit] = await fx.sql`SELECT count(*)::int n FROM audit.events WHERE command='cre_report.observed' AND project_id=${fx.projectA}`;
    expect(audit!.n).toBeGreaterThan(0);
  });

  it("allocates the next public sequence by numeric rather than lexical history order", async () => {
    const initial = await report();
    expect(initial.statusCode, initial.body).toBe(200);
    for (const sequence of ["9", "10"]) {
      await fx.sql`INSERT INTO core.cre_reports(project_id,registry_version_id,report)
        VALUES(${fx.projectA},${versionId},${fx.sql.json({...initial.json<Record<string, unknown>>(),sequence})})`;
    }
    const next = await report();
    expect(next.statusCode, next.body).toBe(200);
    expect(next.json().sequence).toBe("11");
  });

  it("returns stable observations for retries and rejects key reuse with a different destination", async () => {
    const key = idempotencyKey(); const initial = await report({}, token, fx.projectA, key);
    const repeated = await report({}, token, fx.projectA, key);
    expect(repeated.statusCode, repeated.body).toBe(200); expect(repeated.json()).toEqual(initial.json());
    const conflict = await report({ ttlSeconds: "301" }, token, fx.projectA, key);
    expect(conflict.statusCode).toBe(409);
    const [stored] = await fx.sql`SELECT count(*)::int n FROM core.cre_reports WHERE project_id=${fx.projectA} AND report ->> 'sequence'=${initial.json().sequence}`;
    expect(stored!.n).toBe(1);
  });

  it("releases a timed-out manual reservation without leaving a partial report", async () => {
    const key = idempotencyKey();
    const count = await reportCount();
    await fx.sql.begin(async blocker => {
      await blocker`SELECT pg_advisory_xact_lock(hashtextextended(${"cre-report-key:" + key}, 0))`;
      const started = performance.now();
      const busy = await report({}, token, fx.projectA, key);
      const elapsed = performance.now() - started;
      expect(elapsed).toBeGreaterThanOrEqual(2400);
      expect(elapsed).toBeLessThan(4500);
      expect(busy.statusCode).toBe(409);
      expect(busy.json()).toMatchObject({ code: "CONCURRENT_REQUEST", retryable: true });
    });
    expect(await reportCount()).toBe(count);
    const retried = await report({}, token, fx.projectA, key);
    expect(retried.statusCode).toBe(200);
    expect((await report({}, token, fx.projectA, key)).json()).toEqual(retried.json());
    expect(await reportCount()).toBe(count + 1);
  });

  it("starts a one-second TTL only after the concurrent report reservation releases", async () => {
    const key = idempotencyKey();
    let released = false;
    let samples = 0;
    const sample = "2026-10-27T12:00:46.988Z";
    const controlled = await buildServer(loadConfig(testEnv()), reportClock(fx.appSql, () => {
      samples++;
      expect(released).toBe(true);
      return sample;
    }, () => "2026-10-27T12:00:46.999Z"));
    let pending: ReturnType<typeof report> | undefined;
    try {
      await fx.sql.begin(async blocker => {
        const [owner] = await blocker<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        await blocker`SELECT pg_advisory_xact_lock(hashtextextended(${'cre-report-key:' + key},0))`;
        pending = controlled.inject({ method: "POST", url: `/api/v1/projects/${fx.projectA}/cre-reports`,
          headers: { authorization: `Bearer ${token}`, "idempotency-key": key },
          payload: {publicKey, chainId: String(loadConfig(testEnv()).chainId), receiver, ttlSeconds: "1"},
        }).then(response => response);
        let waiting = false;
        for (let attempt = 0; attempt < 100; attempt++) {
          const [blocked] = await fx.sql<{ waiting: boolean }[]>`SELECT EXISTS(SELECT 1 FROM pg_stat_activity
            WHERE ${owner!.pid} = ANY(pg_blocking_pids(pid))) AS waiting`;
          if (blocked?.waiting) { waiting = true; break; }
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        expect(waiting).toBe(true);
        expect(samples).toBe(0);
        released = true;
      });
      const response = await pending!;
      expect(response.statusCode, response.body).toBe(200);
      expect(samples).toBeGreaterThan(0);
      expect(response.json().observedAt).toBe(String(Math.floor(Date.parse(sample) / 1000)));
      expect(BigInt(response.json().validUntil) - BigInt(response.json().observedAt)).toBe(1n);
    } finally { await controlled.close(); }
  });

  it("rolls back TTL1 health evaluated at .988 when 92ms crosses the expiry second, then permits the same key", async () => {
    const key = idempotencyKey();
    let sampled = "2026-10-27T12:00:46.988Z";
    let finished = "2026-10-27T12:00:47.080Z";
    const controlled = await buildServer(loadConfig(testEnv()), reportClock(fx.appSql,
      () => sampled, () => finished));
    const observe = () => controlled.inject({ method: "POST", url: `/api/v1/projects/${fx.projectA}/cre-reports`,
      headers: { authorization: `Bearer ${token}`, "idempotency-key": key },
      payload: {publicKey, chainId: String(loadConfig(testEnv()).chainId), receiver, ttlSeconds: "1"},
    });
    try {
      const before = await fx.sql`SELECT id FROM core.cre_reports WHERE project_id=${fx.projectA}`;
      const expired = await observe();
      expect(expired.statusCode, expired.body).toBe(503);
      expect(expired.json()).toMatchObject({code: "CRE_OBSERVATION_EXPIRED", retryable: true});
      expect(await fx.sql`SELECT id FROM core.cre_reports WHERE project_id=${fx.projectA}`).toEqual(before);
      expect(await fx.sql`SELECT key FROM core.idempotency_keys WHERE key=${key}`).toHaveLength(0);
      sampled = "2026-10-27T12:00:47.988Z";
      finished = "2026-10-27T12:00:47.999Z";
      const retry = await observe();
      expect(retry.statusCode, retry.body).toBe(200);
      expect(retry.json().observedAt).toBe(String(Math.floor(Date.parse("2026-10-27T12:00:46.988Z") / 1000) + 1));
      expect(BigInt(retry.json().validUntil) - BigInt(retry.json().observedAt)).toBe(1n);
    } finally { await controlled.close(); }
  });

  it("detects a review credential expiring during the lock wait without changing approved bytes", async () => {
    const isolated = await setupFixture();
    const server = await buildServer(loadConfig(testEnv()), isolated.appSql);
    try {
      const operator = await signIn(server, isolated.operatorA);
      const approver = await signIn(server, isolated.disclosureApproverA);
      const midnight = (Math.floor(Date.now() / 86_400_000) + 2) * 86_400_000;
      const attestationEnd = midnight + 60_000;
      const catalogId = randomUUID(), proposalId = randomUUID(), claimId = randomUUID();
      const artifactId = randomUUID(), uploadId = randomUUID(), caseId = randomUUID();
      const assignmentId = randomUUID(), attestationId = randomUUID();
      const claimType = `clock_${randomUUID().replaceAll("-", "")}`;
      const hash = `0x${"ab".repeat(32)}`;
      const catalog = { claimType, displayName: "Clock boundary fixture", description: null,
        definition: { fields: [{ key: "number", label: "Number", type: "string", required: true }] } };
      await isolated.sql.begin(async tx => {
        await tx`INSERT INTO core.registry_proposals(id,kind,item_key,item_version,payload,rationale,effective_from,proposed_by_subject_id)
          VALUES(${proposalId},'claim_type',${claimType},1,${tx.json(catalog)},'Synthetic clock test',now()-interval '1 day',${isolated.operatorSubjectA})`;
        await tx`INSERT INTO core.claim_types(id,claim_type,catalog_version,display_name,definition,effective_from)
          SELECT ${catalogId},item_key,1,'Clock boundary fixture',payload->'definition',effective_from
          FROM core.registry_proposals WHERE id=${proposalId}`;
        await tx`UPDATE core.registry_proposals SET state='approved',decided_by_subject_id=${isolated.reviewerSubjectA},decided_at=now(),
          decision_reason='Synthetic test only',materialized_id=${catalogId},version=2 WHERE id=${proposalId}`;
        await tx`INSERT INTO core.artifacts(id,project_id,kind,content_hash,sensitivity)
          VALUES(${artifactId},${isolated.projectA},'raw_source',${hash},'restricted')`;
        await tx`INSERT INTO core.object_uploads(id,project_id,object_key,content_hash,byte_size,content_type,sensitivity,state,promoted_artifact_id)
          VALUES(${uploadId},${isolated.projectA},${uploadId},${hash},123,'application/pdf','restricted','promoted',${artifactId})`;
        await tx`INSERT INTO core.claims(id,project_id,claim_type,value_text,source_coordinate,grade,catalog_entry_id,catalog_version,structured_values,document_upload_ids,as_of)
          VALUES(${claimId},${isolated.projectA},${claimType},'Synthetic licence','{}','verified',
            ${catalogId},1,'{"number":"SYNTHETIC-1"}',${[uploadId]}::uuid[],current_date)`;
        await tx`INSERT INTO core.verification_cases(id,project_id,schema_id,state)
          VALUES(${caseId},${isolated.projectA},${isolated.schemaA},'signed')`;
        await tx`INSERT INTO core.assignments(id,case_id,subject_id,credential_id)
          VALUES(${assignmentId},${caseId},${isolated.reviewerSubjectA},${isolated.credentialA})`;
        await tx`INSERT INTO core.verification_attestations(id,case_id,assignment_id,credential_id,schema_id,
          attestation_type,claim_scope,evidence_snapshot_hash,limitations,credential_status_snapshot,method_version,
          policy_version,payload_hash,signature,signer_wallet_address,signed_at,valid_until,state)
          VALUES(${attestationId},${caseId},${assignmentId},${isolated.credentialA},${isolated.schemaA},
            'professional_signoff',${[claimId]}::uuid[],${hash},'Synthetic clock fixture only',
            '{"status":"valid"}','1','1',${hash},${`0x${"12".repeat(65)}`},${isolated.reviewerA.address},now()-interval '1 hour',${new Date(attestationEnd)},'signed')`;
      });
      const assessed = await server.inject({ method: "POST", url: `/api/v1/projects/${isolated.projectA}/evidence-ledger`,
        headers: { authorization: `Bearer ${operator}`, "idempotency-key": idempotencyKey() }, payload: {} });
      expect(assessed.statusCode, assessed.body).toBe(200);
      const published = await publishProject(server, isolated.sql, { drafter: operator, publisher: approver }, isolated.projectA,
        { projection: await projectProjection(isolated.sql, isolated.projectA, { evidenceLedger: assessed.json().publicProjection }) });
      expect(published.statusCode, published.body).toBe(200);
      const approvedId = published.json().id as string;
      const before = await isolated.sql`SELECT content_hash,public_projection FROM core.registry_entry_versions WHERE id=${approvedId}`;
      const keyOf = await projectKeyOf(isolated.sql, isolated.projectA);
      const observe = (key: string, ttlSeconds = "300") => server.inject({ method: "POST", url: `/api/v1/projects/${isolated.projectA}/cre-reports`,
        headers: { authorization: `Bearer ${operator}`, "idempotency-key": key },
        payload: { publicKey: keyOf, chainId: String(loadConfig(testEnv()).chainId), receiver, ttlSeconds } });
      const current = await observe(idempotencyKey());
      expect(current.statusCode, current.body).toBe(200);
      expect(current.json().status).toBe(1);
      const key = idempotencyKey();
      let pending: ReturnType<typeof observe> | undefined;
      await isolated.sql.begin(async blocker => {
        const [owner] = await blocker<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        await blocker`SELECT pg_advisory_xact_lock(hashtextextended(${'cre-report-key:' + key},0))`;
        await blocker`UPDATE core.credentials SET expires_at=clock_timestamp()+interval '1 second' WHERE id=${isolated.credentialA}`;
        pending = observe(key).then(response => response);
        let waiting = false;
        for (let attempt = 0; attempt < 100; attempt++) {
          const [blocked] = await isolated.sql<{ waiting: boolean }[]>`
            SELECT EXISTS(SELECT 1 FROM pg_stat_activity
              WHERE ${owner!.pid} = ANY(pg_blocking_pids(pid))) AS waiting
          `;
          if (blocked?.waiting) { waiting = true; break; }
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        expect(waiting).toBe(true);
        await blocker`SELECT pg_sleep(1.2)`;
      });
      const expired = await pending!;
      expect(expired.statusCode, expired.body).toBe(200);
      expect(expired.json().status).toBe(2);
      expect(expired.json().contentHash).toBe(current.json().contentHash);
      expect(await isolated.sql`SELECT content_hash,public_projection FROM core.registry_entry_versions WHERE id=${approvedId}`).toEqual(before);

      // A health query can itself wait after its evaluation timestamp has already been bound.
      // Its positive result must retain that earlier observation time, not claim post-expiry health.
      await isolated.sql`UPDATE core.credentials SET expires_at=date_trunc('second',clock_timestamp())+interval '2 seconds'
        WHERE id=${isolated.credentialA}`;
      const [expiry] = await isolated.sql<{epoch:string}[]>`SELECT extract(epoch FROM expires_at)::bigint::text AS epoch
        FROM core.credentials WHERE id=${isolated.credentialA}`;
      await delayedHealth(isolated.sql,"PERFORM pg_advisory_xact_lock(hashtextextended('cre-health-delay-test',0))",async () => {
        let delayed: ReturnType<typeof observe> | undefined;
        await isolated.sql.begin(async blocker => {
          const [owner] = await blocker<{pid:number}[]>`SELECT pg_backend_pid() AS pid`;
          await blocker`SELECT pg_advisory_xact_lock(hashtextextended('cre-health-delay-test',0))`;
          delayed = observe(idempotencyKey(),"300").then(response => response);
          let waiting = false;
          for(let attempt=0;attempt<100;attempt++) {
            const [blocked] = await isolated.sql<{waiting:boolean}[]>`SELECT EXISTS(SELECT 1 FROM pg_stat_activity
              WHERE ${owner!.pid}=ANY(pg_blocking_pids(pid))) AS waiting`;
            if(blocked?.waiting) {waiting=true;break;}
            await new Promise(resolve => setTimeout(resolve,10));
          }
          expect(waiting).toBe(true);
          await blocker`SELECT pg_sleep(GREATEST(0,${expiry!.epoch}::numeric+0.1-extract(epoch FROM clock_timestamp())))`;
        });
        const historical = await delayed!;
        expect(historical.statusCode,historical.body).toBe(200);
        expect(historical.json().status).toBe(1);
        expect(BigInt(historical.json().observedAt)).toBeLessThan(BigInt(expiry!.epoch));
        expect(BigInt(historical.json().validUntil)-BigInt(historical.json().observedAt)).toBe(300n);
        const fresh = await observe(idempotencyKey(),"300");
        expect(fresh.statusCode,fresh.body).toBe(200);
        expect(fresh.json().status).toBe(2);
        expect(fresh.json().contentHash).toBe(historical.json().contentHash);
      });
      expect(await isolated.sql`SELECT content_hash,public_projection FROM core.registry_entry_versions WHERE id=${approvedId}`).toEqual(before);
      // Move only the final Registry sample across the boundary. Then
      // reopen the same key and issue a new observation at the new time.
      const cross = async (edge: number, changes = true) => {
        let sampled = new Date(edge - 200).toISOString();
        const db = reportClock(isolated.appSql, () => sampled, () => sampled, () => {
          sampled = new Date(edge).toISOString();
        });
        await withOrderedRpc(async rpc => {
          rpc.setTime(toHex(Math.floor((edge - 200) / 1000)));
          const issue = (key: string) => rpc.observe(key, "300", keyOf, operator, "1", isolated.projectA);
          const key = idempotencyKey();
          const first = (await issue(key)).json();
          expect(first.status).toBe(1);
          const verify = () => rpc.lookup(first.sequence, key, operator, isolated.projectA);
          const result = await verify();
          if (!changes) {
            expect(result.json()).toEqual(first);
            return;
          }
          expect(result.json()).toMatchObject({ code: "CONCURRENT_REQUEST", retryable: true });
          rpc.setTime(toHex(Math.floor(edge / 1000)));
          expect((await verify()).statusCode).toBe(404);
          expect((await issue(idempotencyKey())).json().status).toBe(2);
        }, db);
      };
      const credentialEnd = midnight - 300_500;
      await isolated.sql`UPDATE core.credentials SET expires_at=${new Date(credentialEnd)}
        WHERE id=${isolated.credentialA}`;
      await cross(credentialEnd);
      await isolated.sql`UPDATE core.credentials SET expires_at=${new Date(attestationEnd + 86_400_000)}
        WHERE id=${isolated.credentialA}`;
      // Introduce earlier boundaries last so that each branch independently
      // transitions from a healthy approval to a re-review requirement.
      await cross(attestationEnd);
      await isolated.sql`UPDATE core.object_uploads SET valid_until=${new Date(midnight - 1).toISOString().slice(0, 10)}::date
        WHERE id=${uploadId}`;
      await cross(midnight);
      await isolated.sql`UPDATE core.claims SET stale_since=${new Date(midnight - 60_000)}, stale_reason='Synthetic expiry'
        WHERE id=${claimId}`;
      await cross(midnight - 60_000);
      const addPolicy = async (edge: number, gate: string, foreign: boolean) => {
        await isolated.sql`INSERT INTO core.compliance_policy_sets
          (id,rule_set_id,rule_set_version,gate_id,jurisdiction_profile,effective_from,definition,state)
          SELECT ${randomUUID()},${randomUUID()},'1.0.0',${gate},
            CASE WHEN ${foreign} THEN CASE WHEN host_country_iso3='AUS' THEN 'MNG' ELSE 'AUS' END
              ELSE host_country_iso3 END,${new Date(edge)},'{"requirements":[]}','effective'
          FROM core.projects WHERE id=${isolated.projectA}`;
      };
      await addPolicy(midnight - 120_000, "stage.exploration", false);
      await cross(midnight - 120_000);
      await addPolicy(midnight - 180_000, "stage.exploration", true);
      await addPolicy(midnight - 180_000, "unrelated", false);
      await cross(midnight - 180_000, false);
    } finally {
      await server.close();
      await isolated.close();
    }
  });

  it("uses the decoded project ID for ordered issuance, retries and verification", async () => {
    await withOrderedRpc(async ({ observe, lookup }) => {
      const key = idempotencyKey();
      const encoded = "%" + fx.projectA.charCodeAt(0).toString(16) + fx.projectA.slice(1);
      const first = await observe(key, "300", publicKey, token, "1", encoded);
      expect(first.statusCode, first.body).toBe(200);
      expect((await lookup(first.json().sequence, key)).json()).toEqual(first.json());
      expect((await observe(key)).json()).toEqual(first.json());
      expect((await observe(key, "301")).statusCode).toBe(409);
    });
  });

  it("matches scoped bindings across UUID case without expanding project access", async () => {
    await withOrderedRpc(async ({ observe, lookup, calls }) => {
      const key = idempotencyKey();
      const upper = fx.projectA.toUpperCase();
      const first = await observe(key, "300", publicKey, scoped, "1", upper);
      expect(first.statusCode, first.body).toBe(200);
      const snapshot = first.json();
      expect((await observe(key, "300", publicKey, scoped)).json()).toEqual(snapshot);
      expect((await lookup(snapshot.sequence, key, scoped, upper)).json()).toEqual(snapshot);
      const before = calls();
      const foreign = fx.otherProjectA.toUpperCase();
      expect((await observe(key, "300", publicKey, scoped, "1", foreign)).statusCode).toBe(403);
      expect((await lookup(snapshot.sequence, key, scoped, foreign)).statusCode).toBe(403);
      expect(calls()).toBe(before);
    });
  });

  it("prioritizes expiry during a failed destination read over a retryable outage", async () => {
    let now = "2026-10-27T12:00:00Z";
    await withOrderedRpc(async ({ observe, lookup, setResponse, duringRead, setTime }) => {
      setTime(toHex(Date.parse(now) / 1000));
      const key = idempotencyKey();
      const first = (await observe(key, "1")).json();
      setResponse("error");
      expect((await lookup(first.sequence, key)).statusCode).toBe(503);
      duringRead(async () => { now = "2026-10-27T12:00:01Z"; });
      const expired = await lookup(first.sequence, key);
      expect(expired.statusCode).toBe(409);
      expect(expired.json()).toMatchObject({ code: "CRE_OBSERVATION_EXPIRED", retryable: false });
      setResponse(`0x${"00".repeat(288)}`);
      expect((await observe(key, "1")).json()).toEqual(first);
      const fresh = idempotencyKey();
      setTime(toHex(Date.parse(now) / 1000));
      const next = (await observe(fresh, "1")).json();
      expect((await lookup(next.sequence, fresh)).statusCode).toBe(200);
    }, reportClock(fx.appSql, () => now, () => now));
  });

  it.each(["uppercase", "escaped"])("reads legacy %s project hashes with the original payload", async mode => {
    await withOrderedRpc(async ({ observe, lookup }) => {
      const key = idempotencyKey();
      const spelling = mode === "uppercase" ? fx.projectA.toUpperCase()
        : "%" + fx.projectA.charCodeAt(0).toString(16) + fx.projectA.slice(1);
      const first = await observe(key, "300", publicKey, token, "1", spelling);
      expect(first.statusCode, first.body).toBe(200);
      const snapshot = first.json();
      expect((await lookup(snapshot.sequence, key)).json()).toEqual(snapshot);
      const legacy = mutationHash("POST", `/api/v1/projects/${spelling}/cre-reports`, fx.operatorSubjectA, {
        publicKey, chainId: snapshot.chainId, receiver, ttlSeconds: "300", ordered: true, workflowEpoch: "1",
      });
      const changed = await fx.sql`UPDATE core.idempotency_keys SET request_hash=${legacy}
        WHERE response_snapshot=${fx.sql.json(snapshot)} AND key LIKE chr(10) || 'cre-ordered:%'`;
      expect(changed.count).toBe(1);
      expect((await observe(key, "300", publicKey, token, "1", spelling)).json()).toEqual(snapshot);
      expect((await lookup(snapshot.sequence, key, token, spelling)).json()).toEqual(snapshot);
      expect((await observe(key, "301", publicKey, token, "1", spelling)).statusCode).toBe(409);
    });
  });

  it("rolls back a report and reservation when persistence crosses the deadline", async () => {
    const start = "2026-10-27T12:00:00Z";
    let checks = 0;
    const db = reportClock(fx.appSql, () => start, () => ++checks === 2 ? "2026-10-27T12:00:01Z" : start);
    await withOrderedRpc(async ({ observe, setTime }) => {
      setTime(toHex(Date.parse(start) / 1000));
      const before = await reportCount();
      const key = idempotencyKey();
      const expired = await observe(key, "1");
      expect(expired.json()).toMatchObject({ code: "CRE_OBSERVATION_EXPIRED", retryable: true });
      expect(await reportCount()).toBe(before);
      expect((await observe(key, "1")).statusCode).toBe(200);
      expect(await reportCount()).toBe(before + 1);
    }, db);
  });

  it("distinguishes an unavailable first version from a missing publication and releases the key", async () => {
    const isolated = await setupFixture();
    const api = await buildServer(loadConfig(testEnv()), isolated.appSql);
    try {
      const auth = await signIn(api, isolated.operatorA);
      const project = isolated.projectA;
      const entry = randomUUID();
      const projectKey = await projectKeyOf(isolated.sql, project);
      await isolated.sql`INSERT INTO core.registry_entries (id,registry_type,subject_id,public_key)
        VALUES (${entry},'project',${project},${projectKey})`;
      const publish = (version: number) => isolated.sql`
        INSERT INTO core.registry_entry_versions (id,entry_id,version,status,public_projection,
          content_hash,source_snapshot_hash,policy_version,schema_version,published_at)
        VALUES (${randomUUID()},${entry},${version},'published','{}'::jsonb,
          ${"0x" + "55".repeat(32)},${"0x" + "66".repeat(32)},'1','1',now())`;
      await withOrderedRpc(async ({ observe, calls }) => {
        const key = idempotencyKey();
        const issue = () => observe(key, "300", projectKey, auth, "1", project);
        expect((await issue()).statusCode).toBe(404);
        expect(calls()).toBe(0);
        await publish(2);
        const gap = await issue();
        expect(gap.statusCode, gap.body).toBe(503);
        expect(gap.json()).toMatchObject({ code: "CRE_PUBLICATION_GAP", retryable: true });
        expect(await isolated.sql`SELECT id FROM core.cre_reports WHERE project_id=${project}`).toHaveLength(0);
        await publish(1);
        const recovered = await issue();
        expect(recovered.statusCode, recovered.body).toBe(200);
        expect(recovered.json()).toMatchObject({ registryVersion: "1", status: 2 });
      }, isolated.appSql);
    } finally {
      await api.close();
      await isolated.close();
    }
  });

  it("serializes concurrent DON requests into one byte-identical observation", async () => {
    const key = idempotencyKey();
    const responses = await Promise.all(Array.from({length: 4}, () => report({}, token, fx.projectA, key)));
    for (const response of responses) {
      expect(response.statusCode, response.body).toBe(200);
      expect(response.body).toBe(responses[0]!.body);
    }
    const [stored] = await fx.sql`SELECT count(*)::int n FROM core.cre_reports
      WHERE project_id=${fx.projectA} AND report ->> 'sequence'=${responses[0]!.json().sequence}`;
    expect(stored!.n).toBe(1);
  });

  it("enforces authorization, project reach and published identity before issuing a report", async () => {
    expect((await report({}, other)).statusCode).toBe(403);
    expect((await report({}, await signIn(app, fx.proposerA))).statusCode).toBe(403);
    expect([403, 404]).toContain((await report({}, scoped, fx.otherProjectA)).statusCode);
    expect((await report({ publicKey: "not-the-published-key" })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: `/api/v1/projects/${fx.projectA}/cre-reports`, payload: {} })).statusCode).toBe(401);
  });

  it("accepts the CRE workflow's service token — cre_reporter, scope cre_report — and nothing broader", async () => {
    // The workflow authenticates with a service token, not a person session (D7).
    const { subjectId } = await createServiceSubject(fx.sql, { displayName: "CRE workflow", role: "cre_reporter" });
    const cre = await issueTestServiceToken(fx.sql, { subjectId, scopes: ["cre_report"], label: "cre-workflow" });
    const key = idempotencyKey();
    const observed = await orderedLatest(key, cre);
    expect(observed.statusCode, observed.body).toBe(200);
    const [audit] = await fx.sql<{ actor_subject_id: string; effective_role: string }[]>`
      SELECT actor_subject_id, effective_role FROM audit.events
      WHERE command='cre_report.observed' AND actor_subject_id=${subjectId}`;
    expect(audit).toEqual({ actor_subject_id: subjectId, effective_role: "cre_reporter" });

    const lookup = (auth: string, execution = key) => verify(observed.json().sequence, execution, auth);
    const [role] = await fx.appSql`SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname=current_user`;
    expect(role).toEqual({ rolsuper: false, rolbypassrls: false });
    const checked = await lookup(cre);
    expect(checked.statusCode, checked.body).toBe(200);
    expect(checked.json()).toEqual(observed.json());
    expect((await lookup(token)).statusCode).toBe(404);
    const sameKeyOtherActor = await orderedLatest(key, token);
    expect(sameKeyOtherActor.statusCode).toBe(200);
    expect(sameKeyOtherActor.json().sequence).not.toBe(observed.json().sequence);
    expect((await lookup(cre)).json()).toEqual(observed.json());
    expect((await lookup(cre, idempotencyKey())).statusCode).toBe(404);
    const manualKey = idempotencyKey();
    const manual = await report({}, cre, fx.projectA, manualKey);
    expect((await lookup(cre, manualKey)).statusCode).toBe(404);
    expect((await verify(manual.json().sequence, manualKey, cre)).statusCode).toBe(404);
    expect((await lookup(other)).statusCode).toBe(403);
    expect((await lookup(fx.scanServiceToken)).statusCode).toBe(403);

    // The same token reaches no unrelated route.
    expect((await app.inject({ method: "GET", url: `/api/v1/projects/${fx.projectA}`, headers: { authorization: `Bearer ${cre}` } })).json().code)
      .toBe("SERVICE_TOKEN_ROUTE_DENIED");

    // A scan token has the wrong scope.
    const denied = await report({}, fx.scanServiceToken);
    expect(denied.statusCode).toBe(403);
    expect(denied.json().code).toBe("SERVICE_TOKEN_SCOPE_DENIED");
  });

  it("uses a record-local sequence without exposing other project report volume", async () => {
    const published = await publishProject(app, fx.sql, { drafter: token, publisher }, fx.otherProjectA);
    expect(published.statusCode, published.body).toBe(200);
    const otherKey = await projectKeyOf(fx.sql, fx.otherProjectA);
    const response = await report({publicKey: otherKey}, token, fx.otherProjectA);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().sequence).toBe("1");
  });

  it("rejects caller-supplied status, wrong chain, zero address and invalid TTLs", async () => {
    for (const payload of [{ ordered: true }, { workflowEpoch: "1" }, { ordered: true, workflowEpoch: "0" },
      { ordered: true, workflowEpoch: "18446744073709551616" }, { status: 1 }, { chainId: "99999999" }, { receiver: `0x${"0".repeat(40)}` },
      { ttlSeconds: "0" }, { ttlSeconds: "3601" }, { ttlSeconds: 300 }, { ttlSeconds: "1.5" },
      { chainId: "1.5" }, { chainId: "Infinity" }, { ttlSeconds: "NaN" }, { publicKey: "" }]) {
      const response = await report(payload); expect(response.statusCode, response.body).toBe(400);
    }
  });

  // In the Receiver ABI sequence is the penultimate 32-byte word.
  function withSequence(cursor: string, sequence: bigint) {
    return cursor.slice(0, -128) + toHex(sequence, { size: 32 }).slice(2) + cursor.slice(-64);
  }

  async function withOrderedRpc(run: (rpc: {
    observe: (key?: string, ttlSeconds?: string, requestedKey?: string, auth?: string, expectedEpoch?: string, projectPath?: string) => ReturnType<typeof report>;
    lookup: (sequence: string, key: string, auth?: string, projectPath?: string) => ReturnType<typeof report>;
    setTime: (timestamp: string) => void;
    reorg: () => void;
    setBinding: (id: bigint, owner: bigint) => void;
    duringRead: (action: () => Promise<void>) => void;
    setLifecycle: (paused: boolean, activated?: bigint) => void;
    setResponse: (result: string, chain?: number) => void;
    calls: () => number;
    synchronize: (results: string[]) => void;
    setEpochs: (active: bigint, observed: bigint) => void;
    setLimit: (seconds: bigint) => void;
    state: (version: bigint, hash?: `0x${string}`, chain?: number, target?: `0x${string}`, id?: `0x${string}`) => string;
  }) => Promise<void>, db = fx.appSql) {
    const config = loadConfig(testEnv());
    const record = keccak256(toBytes(`mpc-registry:project:${publicKey}`));
    const state = (version: bigint, hash = record, chain = config.creChainId, target = receiver as `0x${string}`, id = record) =>
      encodeAbiParameters(parseAbiParameters("uint256,address,bytes32,uint64,bytes32,uint64,uint64,uint64,uint8"),
        [BigInt(chain), target, id, version, hash, 1n, 2n, version, 2]);
    const gasLimits: unknown[] = [];
    let pending: string[] = [];
    let release!: () => void;
    const ready = new Promise<void>(resolve => { release = resolve; });
    let calls = 0;
    let maxTTL = 3600n;
    let activeEpoch = 1n;
    let observationEpoch: bigint | undefined;
    let timestamp: string | undefined;
    const blocks = new Map<string, { hash: string; timestamp: string }>();
    // Promise.all can reject before all getters reach the server. Keep
    // previously issued pins for late arrivals. A selector may run only once
    // per pin, even if the canonical re-read has already completed.
    const pins = new Map<string, Set<string>>();
    const rechecked = new Set<string>();
    const invalidPins: string[] = [];
    function readBlock(tag: string) {
      const number = tag === "latest" ? toHex(blocks.size + 1) : tag;
      if (tag === "latest") {
        const hash = keccak256(toBytes(randomUUID()));
        blocks.set(number, { hash, timestamp: timestamp ?? toHex(Math.floor(Date.now() / 1000)) });
        pins.set(hash, new Set());
      }
      const block = blocks.get(number);
      if (!block) return "error";
      if (tag !== "latest") {
        rechecked.add(block.hash);
        if (reorg) {
          reorg = false;
          block.hash = keccak256(toBytes(randomUUID()));
        }
      }
      return { number, ...block };
    }
    let reorg = false;
    let workflowId = 1n, owner = 1n;
    let onRead: (() => Promise<void>) | undefined;
    let paused = false;
    let activated = 1n;
    let chainId = config.creChainId;
    let data = `0x${"00".repeat(288)}`;
    const getters = new Map<string, () => bigint>([
      [toFunctionSelector("maxReportTTL()"), () => maxTTL],
      [toFunctionSelector("workflowEpoch()"), () => activeEpoch],
      [toFunctionSelector("observationEpoch(bytes32)"), () => observationEpoch ?? (/^0x0+$/.test(data) ? 0n : 1n)],
      [toFunctionSelector("expectedWorkflowId()"), () => workflowId],
      [toFunctionSelector("expectedWorkflowOwner()"), () => owner],
      [toFunctionSelector("paused()"), () => paused ? 1n : 0n],
      [toFunctionSelector("epochActivatedAt()"), () => activated],
    ]);
    async function readCall(input: { gas: string; data: string }, pin: { blockHash: string; requireCanonical: boolean }) {
      gasLimits.push(input.gas);
      const selector = input.data.slice(0, 10);
      const selected = pins.get(pin?.blockHash);
      if (!selected || pin.requireCanonical !== true || selected.has(selector)) {
        invalidPins.push(selector);
        return "error";
      }
      selected.add(selector);
      const getter = getters.get(selector);
      if (getter) return toHex(getter(), { size: 32 });
      if (selector !== toFunctionSelector("getState(bytes32)")) return "error";
      if (!pending.length) return data;
      const next = pending.shift()!;
      if (pending.length === 0) release();
      await ready;
      return next;
    }
    const rpc = createServer(async (req, res) => {
      calls++;
      let body = "";
      for await (const chunk of req) body += chunk;
      const { id, method, params } = JSON.parse(body);
      let result: unknown = "error";
      if (method === "eth_chainId") result = toHex(chainId);
      if (method === "eth_call") result = await readCall(params[0], params[1]);
      if (method === "eth_getBlockByNumber") {
        result = readBlock(params[0]);
        const action = onRead;
        onRead = undefined;
        await action?.();
      }
      res.setHeader("Content-Type", "application/json");
      if (result === "error") {
        res.end(JSON.stringify({ id, jsonrpc: "2.0", error: { code: -32000, message: "rpc-secret" } }));
        return;
      }
      res.end(JSON.stringify({ id, jsonrpc: "2.0", result }));
    });
    await new Promise<void>(resolve => rpc.listen(0, "127.0.0.1", resolve));
    const address = rpc.address();
    if (!address || typeof address === "string") throw new Error("RPC unavailable");
    const server = await buildServer({ ...config, creChainRpcUrl: `http://127.0.0.1:${address.port}/rpc-secret` }, db);
    try {
      const observe = (key = idempotencyKey(), ttlSeconds = "300", requestedKey = publicKey, auth = token, workflowEpoch = String(activeEpoch), projectPath = fx.projectA) => server.inject({ method: "POST",
        url: `/api/v1/projects/${projectPath}/cre-reports`,
        headers: { authorization: `Bearer ${auth}`, "idempotency-key": key },
        payload: { publicKey: requestedKey, chainId: String(config.creChainId), receiver, ttlSeconds, workflowEpoch, ordered: true } });
      const lookup = (sequence: string, key: string, auth = token, projectPath = fx.projectA) => server.inject({ method: "GET",
        url: `/api/v1/projects/${projectPath}/cre-reports/${sequence}/publication`,
        headers: { authorization: `Bearer ${auth}`, "idempotency-key": key } });
      await run({ observe, lookup, state,
        setTime(time) { timestamp = time; },
        reorg() { reorg = true; },
        setBinding(id, address) { workflowId = id; owner = address; },
        duringRead(action) { onRead = action; },
        setLifecycle(value, start = 1n) { paused = value; activated = start; }, calls: () => calls,
        setLimit(seconds) { maxTTL = seconds; },
        setEpochs(active, observed) { activeEpoch = active; observationEpoch = observed; },
        synchronize(results) { observationEpoch = 0n; pending = [...results]; },
        setResponse(result, chain = config.creChainId) { data = result; chainId = chain; } });
      expect(pending).toHaveLength(0);
      expect(invalidPins).toEqual([]);
      for (const [hash, selectors] of pins) {
        if (selectors.size) expect(rechecked.has(hash)).toBe(true);
      }
      for (const gas of gasLimits) expect(gas).toBe("0x186a0");
    } finally {
      release();
      rpc.close();
      await server.close();
    }
  }

  async function verify(sequence: string, key: string, auth = token) {
    const [row] = await fx.sql`SELECT report FROM core.cre_reports WHERE project_id=${fx.projectA} AND report->>'sequence'=${sequence}`;
    let result!: Awaited<ReturnType<typeof report>>;
    await withOrderedRpc(async ({ lookup, setResponse, state, setEpochs }) => {
      if (row && BigInt(row.report.registryVersion) > 1n) {
        setResponse(state(BigInt(row.report.registryVersion), row.report.contentHash));
        setEpochs(1n, 0n);
      }
      result = await lookup(sequence, key, auth);
    });
    return result;
  }

  it("serializes concurrent DON verification with project observations", async () => {
    await withOrderedRpc(async ({ observe, lookup }) => {
      const key = idempotencyKey();
      const first = await observe(key);
      expect(first.statusCode, first.body).toBe(200);
      await delayedHealth(fx.sql, "PERFORM pg_sleep(0.05)", async () => {
        const reads = Array.from({ length: 5 }, () => lookup(first.json().sequence, key));
        const [write, ...checked] = await Promise.all([observe(), ...reads]);
        expect(write.statusCode, write.body).toBe(200);
        for (const result of checked) {
          expect(result.statusCode, result.body).toBe(200);
          expect(result.json()).toEqual(first.json());
        }
      });
    });
  });

  it("bounds both service and person authentication before issuance and verification", async () => {
    const { subjectId } = await createServiceSubject(fx.sql, { displayName: "Deadline test", role: "cre_reporter" });
    const service = await issueTestServiceToken(fx.sql, { subjectId, scopes: ["cre_report"], label: "deadline-test" });
    await withOrderedRpc(async ({ observe, lookup, calls }) => {
      const key = idempotencyKey();
      const first = (await observe(key, "300", publicKey, service)).json();
      const before = calls();
      const leases = await Promise.all(Array.from({ length: fx.appSql.options.max }, () => fx.appSql.reserve()));
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms =>
        timeout(ms >= 7000 && ms <= 8500 ? 100 : ms));
      try {
        for (const auth of [service, token]) {
          const responses = await Promise.all([observe(key, "300", publicKey, auth), lookup(first.sequence, key, auth)]);
          for (const response of responses) {
            expect(response.statusCode, response.body).toBe(409);
            expect(response.json()).toMatchObject({ code: "CONCURRENT_REQUEST", retryable: true });
          }
        }
      } finally {
        spy.mockRestore();
        for (const lease of leases) lease.release();
      }
      expect(calls()).toBe(before);
      expect((await lookup(first.sequence, key, service)).json()).toEqual(first);
    });
  });

  it("bounds token and session row contention without calling the Receiver", async () => {
    const { subjectId } = await createServiceSubject(fx.sql, { displayName: "Token lock", role: "cre_reporter" });
    const service = await issueTestServiceToken(fx.sql, { subjectId, scopes: ["cre_report"], label: "token-lock" });
    await withOrderedRpc(async ({ observe, lookup, calls }) => {
      const key = idempotencyKey();
      const first = (await observe(key, "300", publicKey, service)).json();
      const before = calls();
      await fx.sql.begin(async blocker => {
        await blocker`SELECT id FROM core.service_tokens WHERE subject_id=${subjectId} FOR UPDATE`;
        await blocker`SELECT id FROM core.sessions WHERE subject_id=${fx.operatorSubjectA} FOR UPDATE`;
        const started = performance.now();
        const results = await Promise.all([service, token].flatMap(auth =>
          [observe(key, "300", publicKey, auth), lookup(first.sequence, key, auth)]));
        const elapsed = performance.now() - started;
        expect(elapsed).toBeGreaterThanOrEqual(1400);
        expect(elapsed).toBeLessThan(3500);
        for (const result of results) {
          expect(result.statusCode, result.body).toBe(409);
          expect(result.json()).toMatchObject({ code: "CONCURRENT_REQUEST", retryable: true });
        }
      });
      expect(calls()).toBe(before);
      expect((await lookup(first.sequence, key, service)).json()).toEqual(first);
    });
  }, 5000);

  it("withdraws expired actor transactions from a saturated pool without running them later", async () => {
    const leases = await Promise.all(Array.from({ length: fx.appSql.options.max }, () => fx.appSql.reserve()));
    const work = vi.fn(async () => true);
    try {
      await expect(withActor(reportDatabase(fx.appSql, AbortSignal.timeout(100)), { subjectId: fx.operatorSubjectA }, work))
        .rejects.toMatchObject({ code: "57014" });
    } finally {
      for (const lease of leases) lease.release();
    }
    await fx.appSql`SELECT 1`;
    expect(work).not.toHaveBeenCalled();
  });

  it("shares one deadline across RPC and SQL, rolls back late writes and clears pooled state", async () => {
    const url = new URL(process.env["DATABASE_URL"]!);
    url.username = "mpc_app_login";
    url.password = "app";
    const single = postgres(url.toString(), { max: 1, onnotice: () => {} });
    try {
      const [role] = await single`SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname=current_user`;
      expect(role).toMatchObject({ rolsuper: false, rolbypassrls: false });
      await withOrderedRpc(async ({ observe, lookup }) => {
        const key = idempotencyKey();
        const existingKey = idempotencyKey();
        const existing = (await observe(existingKey)).json();
        const before = await reportCount();
        const timeout = AbortSignal.timeout.bind(AbortSignal);
        await delayedHealth(fx.sql, "PERFORM pg_sleep(20)", async () => {
          for (const run of [() => observe(key), () => lookup(existing.sequence, existingKey)]) {
            const budgets: AbortController[] = [];
            const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
              if (ms < 7000 || ms > 8500) return timeout(ms);
              const controller = new AbortController();
              budgets.push(controller);
              return controller.signal;
            });
            try {
              const pending = run().then(response => response);
              const sleeping = async () => {
                const [row] = await fx.sql`SELECT count(*)::int AS n FROM pg_stat_activity
                  WHERE datname=current_database() AND wait_event='PgSleep' AND query LIKE '%public_evidence_ledger_current%'`;
                return row?.n;
              };
              await expect.poll(sleeping, { timeout: 2500 }).toBe(1);
              expect(budgets).toHaveLength(1);
              budgets[0]!.abort();
              // A post-work flag check cannot interrupt a running 20-second health statement.
              await expect.poll(sleeping, { timeout: 2000 }).toBe(0);
              const response = await pending;
              expect(response.statusCode, response.body).toBe(409);
              expect(response.json()).toMatchObject({ code: "CONCURRENT_REQUEST", retryable: true });
            } finally { spy.mockRestore(); }
          }
        });
        expect(await reportCount()).toBe(before);
        const [session] = await single`SELECT current_setting('lock_timeout') AS lock_wait,
          current_setting('statement_timeout') AS statement_wait, core.current_actor() AS actor`;
        expect(session).toMatchObject({ lock_wait: "0", statement_wait: "0", actor: null });
        const next = (await observe(key)).json();
        expect((await lookup(next.sequence, key)).json()).toEqual(next);
        expect(await reportCount()).toBe(before + 1);
      }, single);
    } finally { await single.end(); }
  });

  it("bounds project lock waits, rolls back issuance and rechecks verification expiry after timeout", async () => {
    const start = "2026-10-27T12:00:00Z";
    let expired = false;
    await withOrderedRpc(async ({ observe, lookup, setTime }) => {
      setTime(toHex(Date.parse(start) / 1000));
      const key = idempotencyKey(), freshKey = idempotencyKey();
      const first = (await observe(key, "1")).json();
      const validKey = idempotencyKey();
      const valid = (await observe(validKey)).json();
      const count = await reportCount();
      await fx.sql.begin(async blocker => {
        await blocker`SELECT pg_advisory_xact_lock(hashtextextended(${"cre-project:" + fx.projectA}, 0))`;
        const started = performance.now();
        const reads = Promise.all([lookup(first.sequence, key), observe(freshKey), lookup(valid.sequence, validKey)]);
        await expect.poll(async () => {
          await blocker`SELECT pg_stat_clear_snapshot()`;
          const [row] = await blocker`SELECT count(*)::int AS waiting FROM pg_stat_activity
            WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))`;
          return row?.waiting;
        }).toBe(3);
        expired = true;
        const [verification, issuance, pending] = await reads;
        const elapsed = performance.now() - started;
        expect(elapsed).toBeGreaterThanOrEqual(1400);
        expect(elapsed).toBeLessThan(3500);
        expect(pending.statusCode).toBe(409);
        expect(pending.json()).toMatchObject({ code: "CONCURRENT_REQUEST", retryable: true });
        expect(verification.statusCode).toBe(409);
        expect(verification.json()).toMatchObject({ code: "CRE_OBSERVATION_EXPIRED", retryable: false });
        expect(issuance.statusCode).toBe(409);
        expect(issuance.json()).toMatchObject({ code: "CONCURRENT_REQUEST", retryable: true });
      });
      expect(await reportCount()).toBe(count);
      expect((await lookup(valid.sequence, validKey)).json()).toEqual(valid);
      setTime(toHex(BigInt(first.validUntil)));
      const fresh = (await observe(freshKey)).json();
      expect((await lookup(fresh.sequence, freshKey)).json()).toEqual(fresh);
      expect(await reportCount()).toBe(count + 1);
    }, reportClock(fx.appSql, () => expired ? "2026-10-27T12:00:01Z" : start,
      () => expired ? "2026-10-27T12:00:01Z" : start));
  });

  it("preserves the authenticated deadline across a failed RPC and blocked snapshot lookup", async () => {
    let now = "2026-10-27T12:00:00Z";
    await withOrderedRpc(async ({ observe, lookup, duringRead, setResponse, setTime }) => {
      setTime(toHex(Date.parse(now) / 1000));
      const key = idempotencyKey();
      const first = (await observe(key, "1")).json();
      const otherKey = idempotencyKey();
      const other = (await observe(otherKey, "1")).json();
      const verify = () => lookup(first.sequence, key);
      await fx.sql.begin(async blocker => {
        setResponse("error");
        duringRead(async () => { await blocker`LOCK TABLE core.registry_entry_versions IN ACCESS EXCLUSIVE MODE`; });
        const pending = verify().then(response => response);
        await expect.poll(async () => {
          await blocker`SELECT pg_stat_clear_snapshot()`;
          const [row] = await blocker`SELECT EXISTS(SELECT 1 FROM pg_stat_activity
            WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))
              AND query LIKE '%v.public_projection%r.id AS report_id%') AS waiting`;
          return row?.waiting;
        }).toBe(true);
        now = "2026-10-27T12:00:01Z";
        const expired = await pending;
        expect(expired.statusCode).toBe(409);
        expect(expired.json()).toMatchObject({ code: "CRE_OBSERVATION_EXPIRED", retryable: false });
      });
      // A pinned chain clock may reach the same deadline before the Registry clock.
      now = "2026-10-27T12:00:00Z";
      setTime(toHex(BigInt(other.validUntil)));
      await fx.sql.begin(async blocker => {
        duringRead(async () => { await blocker`LOCK TABLE core.cre_reports IN ACCESS EXCLUSIVE MODE`; });
        expect((await lookup(other.sequence, otherKey)).json()).toMatchObject({ code: "CRE_OBSERVATION_EXPIRED", retryable: false });
      });
    }, reportClock(fx.appSql, () => now, () => now));
  });

  it("requires the canonical destination clock to reach the observation before verification", async () => {
    await withOrderedRpc(async ({ observe, lookup, setTime, reorg }) => {
      const key = idempotencyKey();
      const first = (await observe(key)).json();
      const verify = () => lookup(first.sequence, key);
      const observed = BigInt(first.observedAt);
      setTime(toHex(observed - 1n));
      reorg();
      expect((await verify()).json().details.reason).toBe("RPC_READ_FAILED");
      const lag = await verify();
      expect(lag.statusCode).toBe(503);
      expect(lag.json()).toMatchObject({ code: "CRE_CLOCK_BEHIND", retryable: true });
      expect((await observe(key)).json()).toEqual(first);
      setTime(toHex(observed));
      expect((await verify()).json()).toEqual(first);
      setTime(toHex(BigInt(first.validUntil)));
      expect((await verify()).json()).toMatchObject({ code: "CRE_OBSERVATION_EXPIRED", retryable: false });
    });
  });

  it("invalidates pre-pause keys through resume and accepts a new epoch only after resume", async () => {
    await withOrderedRpc(async ({ observe, lookup, setTime, setEpochs, setLifecycle, reorg }) => {
      const key = idempotencyKey();
      const first = (await observe(key)).json();
      const verify = () => lookup(first.sequence, key);
      setEpochs(2n, 0n);
      setLifecycle(true);
      reorg();
      expect((await verify()).json().details.reason).toBe("RPC_READ_FAILED");
      const paused = await verify();
      expect(paused.statusCode).toBe(404);
      expect(paused.json().retryable).toBe(false);
      setTime(toHex(BigInt(first.validUntil)));
      expect((await verify()).json()).toMatchObject({ code: "CRE_OBSERVATION_EXPIRED", retryable: false });
      setTime(toHex(BigInt(first.observedAt)));
      setLifecycle(false);
      setEpochs(3n, 0n);
      expect((await verify()).statusCode).toBe(404);
      const fresh = idempotencyKey();
      const next = (await observe(fresh)).json();
      setTime(toHex(BigInt(next.observedAt)));
      expect((await lookup(next.sequence, fresh)).json()).toEqual(next);
    });
  });

  it("preserves a pre-migration snapshot without guessing its epoch from a hash mismatch", async () => {
    await withOrderedRpc(async ({ observe, lookup, setEpochs, setResponse, state }) => {
      const key = idempotencyKey();
      const current = (await observe(key)).json();
      // Reproduce the previous writer: immutable report without an epoch and an
      // ordered reservation pointing to that exact response. No report is edited.
      const legacy = { ...current, sequence: String(BigInt(current.sequence) + 1n) };
      await fx.sql.begin(async tx => {
        await tx`INSERT INTO core.cre_reports(project_id,registry_version_id,report)
          SELECT project_id,registry_version_id,${tx.json(legacy)}
          FROM core.cre_reports WHERE project_id=${fx.projectA} AND report=${tx.json(current)}`;
        const changed = await tx`UPDATE core.idempotency_keys SET response_snapshot=${tx.json(legacy)}
          WHERE response_snapshot=${tx.json(current)} AND key LIKE chr(10) || 'cre-ordered:%'`;
        expect(changed.count).toBe(1);
      });
      const verify = () => lookup(legacy.sequence, key);
      expect((await verify()).json()).toEqual(legacy);
      setEpochs(2n, 0n);
      expect((await verify()).json()).toMatchObject({ code: "CRE_CLOCK_BEHIND", retryable: true });
      setEpochs(1n, 0n);
      expect((await observe(key)).json()).toEqual(legacy);
      expect((await verify()).json()).toEqual(legacy);
      setEpochs(1n, 1n);
      const cursor = state(1n, legacy.contentHash);
      setResponse(withSequence(cursor, BigInt(legacy.sequence)));
      expect((await verify()).json().code).toBe("CRE_DESTINATION_CHANGED");
    });
  });

  it.each(["active", "paused", "ttl"])("distinguishes lag from rotation on a %s Receiver", async condition => {
    await withOrderedRpc(async ({ observe, lookup, setEpochs, setLifecycle, setLimit, setTime }) => {
      const key = idempotencyKey();
      const epoch = 9007199254740993n;
      setEpochs(epoch, 0n);
      const first = (await observe(key)).json();
      const verify = () => lookup(first.sequence, key);
      expect(first).not.toHaveProperty("workflowEpoch");
      const stored = (actor: string) => withActor(fx.appSql, { subjectId: actor }, tx =>
        tx`SELECT workflow_epoch::text AS epoch FROM core.cre_reports
           WHERE project_id=${fx.projectA} AND report->>'sequence'=${first.sequence}`);
      expect(await stored(fx.operatorSubjectA)).toMatchObject([{ epoch: String(epoch) }]);
      expect(await stored(fx.operatorSubjectB)).toHaveLength(0);
      setLifecycle(condition === "paused");
      setLimit(condition === "ttl" ? 60n : 3600n);
      setEpochs(epoch - 1n, 0n);
      const lag = await verify();
      expect(lag.statusCode).toBe(503);
      expect(lag.json()).toMatchObject({ code: "CRE_CLOCK_BEHIND", retryable: true });
      setEpochs(epoch, 0n);
      if (condition !== "active") {
        expect((await verify()).json()).toMatchObject({ code: "CRE_RECEIVER_UNAVAILABLE", retryable: true,
          details: { reason: condition === "paused" ? "RECEIVER_PAUSED" : "TTL_EXCEEDS_RECEIVER_LIMIT" } });
      }
      setLifecycle(false);
      setLimit(3600n);
      expect((await verify()).json()).toEqual(first);
      setLimit(condition === "ttl" ? 60n : 3600n);
      setLifecycle(condition === "paused");
      setEpochs(epoch + 1n, 0n);
      const rotated = await verify();
      expect(rotated.statusCode).toBe(404);
      expect(rotated.json().retryable).toBe(false);
      setTime(toHex(BigInt(first.validUntil)));
      expect((await verify()).json()).toMatchObject({ code: "CRE_OBSERVATION_EXPIRED", retryable: false });
    });
  });

  it("rejects a subject suspended during RPC", async () => {
    const { subjectId } = await createServiceSubject(fx.sql, { displayName: "Reader losing scope", role: "cre_reporter" });
    const service = await issueTestServiceToken(fx.sql, { subjectId, scopes: ["cre_report"], label: "lost-access" });
    await withOrderedRpc(async rpc => {
      const key = idempotencyKey();
      const first = (await rpc.observe(key, "300", publicKey, service)).json();
      const verify = () => rpc.lookup(first.sequence, key, service).then(response => response);
      rpc.duringRead(async () => { await fx.sql`UPDATE core.subjects SET suspended_at=now() WHERE id=${subjectId}`; });
      const rejected = await verify();
      expect(rejected.statusCode).toBe(404);
      expect(rejected.json().retryable).toBe(false);
      expect((await verify()).statusCode).toBe(404);
    });
  });

  it.each(["success", "outage", "lag", "pause", "ttl"])(
    "rejects a reservation changed during a Receiver read (%s)", async outcome => {
      await withOrderedRpc(async rpc => {
        rpc.setEpochs(3n, 0n);
        const key = idempotencyKey();
        const first = (await rpc.observe(key)).json();
        if (outcome === "outage") rpc.setResponse("error");
        if (outcome === "lag") rpc.setEpochs(2n, 0n);
        if (outcome === "pause") rpc.setLifecycle(true);
        if (outcome === "ttl") rpc.setLimit(60n);
        let changed = 0;
        rpc.duringRead(async () => {
          const rows = await fx.sql`UPDATE core.idempotency_keys SET request_hash=repeat('c',64)
            WHERE response_snapshot=${fx.sql.json(first)} AND key LIKE chr(10) || 'cre-ordered:%'`;
          changed = rows.count;
        });
        const rejected = await rpc.lookup(first.sequence, key);
        expect(changed).toBe(1);
        expect(rejected.statusCode).toBe(404);
        expect(rejected.json().retryable).toBe(false);
        const before = rpc.calls();
        expect((await rpc.lookup(first.sequence, key)).statusCode).toBe(404);
        expect(rpc.calls()).toBe(before);
      });
    });

  it("locks the exact reservation during health, then rejects a subsequent binding change", async () => {
    await withOrderedRpc(async rpc => {
      const key = idempotencyKey();
      const first = (await rpc.observe(key)).json();
      const verify = () => rpc.lookup(first.sequence, key).then(response => response);
      await delayedHealth(fx.sql, "PERFORM pg_advisory_xact_lock(238715, 213)", async () => {
        let pending!: ReturnType<typeof verify>;
        await fx.sql.begin(async blocker => {
          await blocker`SELECT pg_advisory_xact_lock(238715, 213)`;
          pending = verify();
          await expect.poll(async () => {
            await blocker`SELECT pg_stat_clear_snapshot()`;
            const [row] = await blocker`SELECT EXISTS(SELECT FROM pg_stat_activity
              WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid))
                AND query LIKE '%public_evidence_ledger_current%') AS waiting`;
            return row!.waiting;
          }).toBe(true);
          await expect(fx.sql`SELECT key FROM core.idempotency_keys
            WHERE response_snapshot=${fx.sql.json(first)} FOR UPDATE NOWAIT`).rejects.toMatchObject({ code: "55P03" });
        });
        expect((await pending).json()).toEqual(first);
      });
      const changed = await fx.sql`UPDATE core.idempotency_keys SET request_hash=repeat('b',64)
        WHERE response_snapshot=${fx.sql.json(first)}`;
      expect(changed.count).toBe(1);
      const before = rpc.calls();
      rpc.setResponse("error");
      expect((await verify()).statusCode).toBe(404);
      expect(rpc.calls()).toBe(before);
    });
  });

  it("rejects a verifier suspended during the final health check", async () => {
    const { subjectId } = await createServiceSubject(fx.sql, { displayName: "Suspended reader", role: "cre_reporter" });
    const service = await issueTestServiceToken(fx.sql, { subjectId, scopes: ["cre_report"], label: "suspension" });
    await withOrderedRpc(async ({ observe, lookup }) => {
      const key = idempotencyKey();
      const first = (await observe(key, "300", publicKey, service)).json();
      const verify = () => lookup(first.sequence, key, service).then(response => response);
      await delayedHealth(fx.sql, "PERFORM pg_advisory_xact_lock(238714, 213)", async () => {
        let checking!: ReturnType<typeof verify>;
        await fx.sql.begin(async blocker => {
          await blocker`SELECT pg_advisory_xact_lock(238714, 213)`;
          checking = verify();
          await expect.poll(async () => {
            await blocker`SELECT pg_stat_clear_snapshot()`;
            const [row] = await blocker`SELECT EXISTS(SELECT FROM pg_stat_activity
              WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid))) AS waiting`;
            return row!.waiting;
          }).toBe(true);
          await blocker`UPDATE core.subjects SET suspended_at=now() WHERE id=${subjectId}`;
        });
        const rejected = await checking;
        expect(rejected.statusCode).toBe(404);
        expect(rejected.json().retryable).toBe(false);
        expect((await verify()).statusCode).toBe(404);
      });
    });
  });

  it("rejects invalid publication paths before RPC", async () => {
    await withOrderedRpc(async ({ lookup, calls }) => {
      for (const sequence of ["0", "01", "-1", "18446744073709551616"]) {
        expect((await lookup(sequence, idempotencyKey())).statusCode).toBe(400);
      }
      expect((await lookup("1", idempotencyKey(), token, "invalid")).statusCode).toBe(400);
      expect(calls()).toBe(0);
    });
  });

  it("prioritizes expiry over an epoch change during RPC without disclosing another key", async () => {
    let now = "2026-10-27T12:00:00Z";
    await withOrderedRpc(async ({ observe, lookup, setEpochs, duringRead, setTime }) => {
      setTime(toHex(Date.parse(now) / 1000));
      const key = idempotencyKey();
      const first = (await observe(key, "1")).json();
      setEpochs(2n, 0n);
      expect((await lookup(first.sequence, key)).statusCode).toBe(404);
      duringRead(async () => { now = "2026-10-27T12:00:01Z"; });
      expect((await lookup(first.sequence, key)).json()).toMatchObject({ code: "CRE_OBSERVATION_EXPIRED", retryable: false });
      expect((await lookup(first.sequence, idempotencyKey())).statusCode).toBe(404);
    }, reportClock(fx.appSql, () => now, () => now));
  });

  it.each(["1970-01-01T00:00:00Z", "invalid-timestamp"])(
    "preserves terminal ordering and binding errors when the recovery clock returns %s", async badTime => {
      const now = new Date().toISOString();
      let time = now;
      await withOrderedRpc(async ({ observe, lookup, state, setResponse, duringRead, setEpochs }) => {
        const key = idempotencyKey();
        const first = (await observe(key)).json();
        const cursor = state(1n, first.contentHash);
        setResponse(withSequence(cursor, BigInt(first.sequence)));
        duringRead(async () => { time = badTime; });
        const stale = await lookup(first.sequence, key);
        expect(stale.statusCode).toBe(409);
        expect(stale.json()).toMatchObject({ code: "CRE_DESTINATION_CHANGED", retryable: false });
        time = now;
        setEpochs(2n, 1n);
        duringRead(async () => { time = badTime; });
        const unbound = await lookup(first.sequence, key);
        expect(unbound.statusCode).toBe(404);
        expect(unbound.json().retryable).toBe(false);
      }, reportClock(fx.appSql, () => now, () => time));
    });

  it("does not retry a consumed observation when the pool fills during the Receiver read", async () => {
    await withOrderedRpc(async ({ observe, lookup, state, setResponse, duringRead }) => {
      const key = idempotencyKey();
      const first = (await observe(key)).json();
      const cursor = state(1n, first.contentHash);
      setResponse(withSequence(cursor, BigInt(first.sequence)));
      const leases: postgres.ReservedSql[] = [];
      duringRead(async () => {
        for (let i = 0; i < fx.appSql.options.max; i++) leases.push(await fx.appSql.reserve());
      });
      try {
        const result = await lookup(first.sequence, key);
        expect(result.statusCode).toBe(409);
        expect(result.json()).toMatchObject({ code: "CRE_DESTINATION_CHANGED", retryable: false });
      } finally {
        for (const lease of leases) lease.release();
      }
      expect((await observe(key)).json()).toEqual(first);
    });
  }, 5000);

  it.each(["later timestamp", "same-version revocation"])(
    "rejects a %s independently of Receiver sequence and version", async condition => {
      await withOrderedRpc(async ({ observe, lookup, setResponse, setTime }) => {
        const prior = (await observe()).json();
        const key = idempotencyKey();
        const report = (await observe(key)).json();
        expect(report.status).not.toBe(3);
        expect(BigInt(prior.sequence)).toBeLessThan(BigInt(report.sequence));
        const observed = BigInt(report.observedAt);
        setTime(toHex(observed + 1n));
        const cursor = (time: bigint, status: number) =>
          encodeAbiParameters(parseAbiParameters("uint256,address,bytes32,uint64,bytes32,uint64,uint64,uint64,uint8"),
            [BigInt(report.chainId), report.receiver, report.recordId, BigInt(report.registryVersion), report.contentHash,
              time, BigInt(report.validUntil), BigInt(prior.sequence), status]);
        // Equal timestamps with an earlier sequence permit a same-version refresh.
        setResponse(cursor(observed, report.status));
        expect((await lookup(report.sequence, key)).json()).toEqual(report);
        setResponse(condition === "later timestamp" ? cursor(observed + 1n, report.status) : cursor(observed, 3));
        const rejected = await lookup(report.sequence, key);
        expect(rejected.statusCode).toBe(409);
        expect(rejected.json()).toMatchObject({ code: "CRE_DESTINATION_CHANGED", retryable: false });
        expect((await observe(key)).json()).toEqual(report);
      });
    });

  it.each(["pause", "limit"])("retains consumed ordering despite a Receiver %s", async condition => {
    await withOrderedRpc(async rpc => {
      const key = idempotencyKey();
      const first = (await rpc.observe(key, "300")).json();
      rpc.setLifecycle(condition === "pause");
      rpc.setLimit(condition === "limit" ? 60n : 3600n);
      rpc.setResponse(withSequence(rpc.state(1n, first.contentHash), BigInt(first.sequence)));
      expect((await rpc.lookup(first.sequence, key)).json())
        .toMatchObject({ code: "CRE_DESTINATION_CHANGED", retryable: false });
    });
  });

  it.each([0n, 1n])("requires a fresh execution when the Receiver leads the sequence by %s", async lead => {
    await withOrderedRpc(async ({ observe, lookup, state, setResponse }) => {
      const key = idempotencyKey();
      const first = (await observe(key)).json();
      const seq = BigInt(first.sequence) + lead;
      const cursor = state(1n, first.contentHash);
      setResponse(withSequence(cursor, seq));
      const stale = await fx.sql.begin(async writer => {
        await writer`SELECT pg_advisory_xact_lock(hashtextextended(${"ledger-project:" + fx.projectA}, 0))`;
        return await lookup(first.sequence, key);
      });
      expect(stale.statusCode).toBe(409);
      expect(stale.json()).toMatchObject({ code: "CRE_DESTINATION_CHANGED", retryable: false,
        message: expect.stringContaining("new execution key") });
      expect((await observe(key)).json()).toEqual(first);
      const freshKey = idempotencyKey();
      const fresh = (await observe(freshKey)).json();
      expect((await lookup(fresh.sequence, freshKey)).json()).toEqual(fresh);
    });
  });

  it("reports terminal expiry before evidence contention while allowing a fresh retry", async () => {
    const start = "2026-10-27T12:00:00Z";
    let now = start;
    await withOrderedRpc(async ({ observe, lookup, setTime, duringRead }) => {
      setTime(toHex(Date.parse(now) / 1000));
      const key = idempotencyKey();
      const first = (await observe(key, "1")).json();
      const localKey = idempotencyKey();
      const local = (await observe(localKey, "1")).json();
      const verify = () => lookup(first.sequence, key);
      await fx.sql.begin(async writer => {
        await writer`SELECT pg_advisory_xact_lock(hashtextextended(${"ledger-project:" + fx.projectA}, 0))`;
        expect((await verify()).json()).toMatchObject({ code: "PUBLICATION_EVIDENCE_BUSY", retryable: true });
        setTime(toHex(BigInt(first.validUntil)));
        expect((await verify()).json()).toMatchObject({ code: "CRE_OBSERVATION_EXPIRED", retryable: false });
        setTime(toHex(BigInt(first.observedAt)));
        expect((await verify()).json().code).toBe("PUBLICATION_EVIDENCE_BUSY");
        duringRead(async () => { now = "2026-10-27T12:00:01Z"; });
        expect((await lookup(local.sequence, localKey)).json()).toMatchObject({ code: "CRE_OBSERVATION_EXPIRED", retryable: false });
      });
      const fresh = idempotencyKey();
      setTime(toHex(Date.parse(now) / 1000));
      const next = (await observe(fresh)).json();
      expect((await lookup(next.sequence, fresh)).json()).toEqual(next);
    }, reportClock(fx.appSql, () => now, () => now));
  });

  it("expires while queued for the CRE project lock before reaching a busy ledger", async () => {
    let now = "2026-10-27T12:00:00Z";
    await withOrderedRpc(async ({ observe, lookup, setTime }) => {
      setTime(toHex(Date.parse(now) / 1000));
      const key = idempotencyKey();
      const first = (await observe(key, "1")).json();
      await fx.sql.begin(async writer => {
        await writer`SELECT pg_advisory_xact_lock(hashtextextended(${"ledger-project:" + fx.projectA}, 0))`;
        let pending: Promise<Awaited<ReturnType<typeof lookup>>> | undefined;
        await fx.sql.begin(async blocker => {
          await blocker`SELECT pg_advisory_xact_lock(hashtextextended(${"cre-project:" + fx.projectA}, 0))`;
          pending = lookup(first.sequence, key).then(response => response);
          await expect.poll(async () => {
            await blocker`SELECT pg_stat_clear_snapshot()`;
            const [row] = await blocker`SELECT EXISTS(SELECT 1 FROM pg_stat_activity
              WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS waiting`;
            return row?.waiting;
          }, { timeout: 3000 }).toBe(true);
          now = "2026-10-27T12:00:01Z";
        });
        const expired = await pending!;
        expect(expired.statusCode).toBe(409);
        expect(expired.json()).toMatchObject({ code: "CRE_OBSERVATION_EXPIRED", retryable: false });
      });
    }, reportClock(fx.appSql, () => now, () => now));
  });

  it.each([
    ["paused", "RECEIVER_PAUSED"],
    ["ttl", "TTL_EXCEEDS_RECEIVER_LIMIT"],
    ["empty", "EMPTY_RETURN_DATA"],
    ["getter", "RPC_READ_FAILED"],
  ])("uses only canonical block time for expiry on %s", async (mode, reason) => {
    const now = "2026-10-27T12:00:00Z";
    await withOrderedRpc(async ({ observe, lookup, setTime, setLifecycle, setLimit, setResponse, reorg }) => {
      setTime(toHex(Date.parse(now) / 1000));
      const key = idempotencyKey();
      const { sequence, validUntil } = (await observe(key)).json();
      const verify = () => lookup(sequence, key);
      setTime(toHex(BigInt(validUntil) - 1n));
      if (mode === "paused") setLifecycle(true);
      if (mode === "ttl") setLimit(60n);
      if (mode === "empty") setResponse("0x");
      if (mode === "getter") setResponse("error");
      expect((await verify()).json().details.reason).toBe(reason);
      setTime(toHex(BigInt(validUntil)));
      reorg();
      expect((await verify()).json().details.reason).toBe("RPC_READ_FAILED");
      const expiry = await verify();
      expect(expiry.statusCode).toBe(409);
      expect(expiry.json()).toMatchObject({ code: "CRE_OBSERVATION_EXPIRED", retryable: false });
    }, reportClock(fx.appSql, () => now, () => now));
  });

  it("never uses another chain's timestamp as evidence of expiry", async () => {
    await withOrderedRpc(async ({ observe, lookup, setTime, setResponse }) => {
      const key = idempotencyKey();
      const { sequence, validUntil } = (await observe(key)).json();
      setTime(toHex(BigInt(validUntil)));
      setResponse("error", 56);
      expect((await lookup(sequence, key)).json().details.reason).toBe("RPC_CHAIN_MISMATCH");
      setResponse("error");
      expect((await lookup(sequence, key)).json().code).toBe("CRE_OBSERVATION_EXPIRED");
    });
  });

  it("rejects malformed chain clocks and expiry at the exact pinned block even if Registry time lags", async () => {
    let now = "2026-10-27T12:00:00Z";
    const sampled = BigInt(Date.parse(now) / 1000);
    await withOrderedRpc(async ({ observe, lookup, setTime }) => {
      const key = idempotencyKey();
      const count = await reportCount();
      for (const time of ["0x", "0x0", "0xgg", "0x10000000000000000"]) {
        setTime(time);
        expect((await observe(key, "1")).json().details.reason).toBe("RPC_READ_FAILED");
      }
      setTime(toHex(sampled + 1n));
      expect((await observe(key, "1")).json().code).toBe("CRE_OBSERVATION_EXPIRED");
      expect(await reportCount()).toBe(count);
      now = "2026-10-27T12:00:01Z";
      const { sequence } = (await observe(key, "1")).json();
      expect((await lookup(sequence, key)).statusCode).toBe(200);
      setTime(toHex(sampled + 2n));
      const expired = await lookup(sequence, key);
      expect(expired.statusCode).toBe(409);
      expect(expired.json()).toMatchObject({ code: "CRE_OBSERVATION_EXPIRED", retryable: false,
        message: expect.stringContaining("new execution key") });
    }, reportClock(fx.appSql, () => now, () => now));
  });

  it("keeps expired retries immutable but denies signing until a new observation", async () => {
    let now = "2026-10-27T12:00:00Z";
    await withOrderedRpc(async ({ observe, lookup, calls, setTime }) => {
      setTime(toHex(Date.parse(now) / 1000));
      const key = idempotencyKey();
      const first = (await observe(key, "1")).json();
      expect((await lookup(first.sequence, key)).statusCode).toBe(200);
      now = "2026-10-27T12:00:01Z";
      expect((await observe(key, "1")).json()).toEqual(first);
      const priorCalls = calls();
      const expired = await lookup(first.sequence, key);
      expect(calls()).toBe(priorCalls);
      expect(expired.statusCode).toBe(409);
      expect(expired.json()).toMatchObject({ code: "CRE_OBSERVATION_EXPIRED", retryable: false,
        message: expect.stringContaining("new execution key") });
      const nextKey = idempotencyKey();
      setTime(toHex(Date.parse(now) / 1000));
      const next = (await observe(nextKey, "1")).json();
      expect(next.sequence).not.toBe(first.sequence);
      expect((await lookup(next.sequence, nextKey)).statusCode).toBe(200);
    }, reportClock(fx.appSql, () => now, () => now));
  });

  it("checks receiver lifecycle before reservation and again before signing", async () => {
    await withOrderedRpc(async ({ observe, lookup, setLifecycle, setEpochs, setBinding, reorg }) => {
      const before = await reportCount();
      const key = idempotencyKey();
      for (const [id, owner] of [[0n, 0n], [0n, 1n], [1n, 0n], [1n, 1n << 160n]] as const) {
        setBinding(id, owner);
        expect((await observe(key)).json().details.reason).toBe("INVALID_STATE");
      }
      setBinding(1n, 1n);
      reorg();
      expect((await observe(key)).json().details.reason).toBe("RPC_READ_FAILED");
      setLifecycle(false, 0n);
      expect((await observe(key)).json().details.reason).toBe("INVALID_STATE");
      setLifecycle(false);
      setEpochs(1n, 1n);
      expect((await observe(key)).json().details.reason).toBe("INVALID_STATE");
      setEpochs(2n, 0n);
      expect((await observe(key, "300", publicKey, token, "1")).json().code).toBe("CRE_EPOCH_MISMATCH");
      setLifecycle(true);
      expect((await observe(key)).json().details.reason).toBe("RECEIVER_PAUSED");
      setLifecycle(false, 9999999999n);
      expect((await observe(key)).statusCode).toBe(503);
      expect(await reportCount()).toBe(before);
      setLifecycle(false);
      const { sequence } = (await observe(key)).json();
      expect((await lookup(sequence, key)).statusCode).toBe(200);
      reorg();
      expect((await lookup(sequence, key)).statusCode).toBe(503);
      setLifecycle(true);
      expect((await lookup(sequence, key)).statusCode).toBe(503);
      setLifecycle(false);
      setEpochs(3n, 0n);
      expect((await lookup(sequence, key)).statusCode).toBe(404);
    });
  });

  async function orderedLatest(key: string, auth = token) {
    const [latest] = await fx.sql`SELECT version,content_hash FROM core.registry_entry_versions WHERE id=${versionId}`;
    let result!: Awaited<ReturnType<typeof report>>;
    await withOrderedRpc(async ({ observe, state, setResponse }) => {
      setResponse(state(BigInt(latest!.version), latest!.content_hash));
      result = await observe(key, "300", publicKey, auth);
    });
    return result;
  }

  const reportCount = () => withActor(fx.appSql, { subjectId: fx.operatorSubjectA }, async tx =>
      (await tx`SELECT count(*)::int AS n FROM core.cre_reports WHERE project_id=${fx.projectA}`)[0]!.n);

  it.each(["POST", "GET"])("cancels an active %s Receiver read on request expiry before RPC timeout", async method => {
    await withOrderedRpc(async ({ observe, lookup, duringRead }) => {
      const key = idempotencyKey();
      const first = method === "GET" ? (await observe(key)).json() : null;
      const before = await reportCount();
      const budget = new AbortController();
      const rpcTimer = AbortSignal.timeout(6000);
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
        if (ms >= 7000 && ms <= 8500) return budget.signal;
        return ms === 6000 ? rpcTimer : timeout(ms);
      });
      let release!: () => void;
      const blocked = new Promise<void>(resolve => { release = resolve; });
      let stalled = false;
      const fallback = setTimeout(() => { stalled = true; release(); }, 2500);
      duringRead(async () => {
        budget.abort();
        await blocked;
      });
      try {
        const result = await (first ? lookup(first.sequence, key) : observe(key));
        expect(budget.signal.aborted).toBe(true);
        expect(spy).toHaveBeenCalledWith(6000);
        expect(rpcTimer.aborted).toBe(false);
        expect(stalled).toBe(false);
        expect(result.statusCode).toBe(409);
        expect(result.json()).toMatchObject({ code: "CONCURRENT_REQUEST", retryable: true });
      } finally {
        clearTimeout(fallback);
        release();
        spy.mockRestore();
      }
      expect(await reportCount()).toBe(before);
      expect((await (first ? lookup(first.sequence, key) : observe(key))).statusCode).toBe(200);
      expect(await reportCount()).toBe(before + (first ? 0 : 1));
    });
  }, 4000);

  it("aborts the ordered RPC read on the independent RPC deadline without reserving a report", async () => {
    await withOrderedRpc(async ({ observe }) => {
      const before = await reportCount();
      const key = idempotencyKey();
      const timeoutSignal = AbortSignal.timeout.bind(AbortSignal);
      const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms =>
        ms === 6000 ? AbortSignal.abort() : timeoutSignal(ms));
      try {
        const result = await observe(key);
        expect(timeout).toHaveBeenCalledWith(6000);
        expect(result.statusCode).toBe(503);
        expect(result.json().details.reason).toBe("RPC_READ_FAILED");
        expect(await reportCount()).toBe(before);
      } finally {
        timeout.mockRestore();
      }
      expect((await observe(key)).statusCode).toBe(200);
    });
  });

  it("isolates ordered keys and enforces the pinned lifetime before bootstrap and refresh", async () => {
    const key = idempotencyKey();
    const manual = await report({}, token, fx.projectA, key);
    expect(manual.statusCode).toBe(200);
    await withOrderedRpc(async ({ observe, state, setResponse, setLimit }) => {
      const before = await reportCount();
      setLimit(60n);
      const rejected = await observe(key);
      expect(rejected.statusCode).toBe(503);
      expect(rejected.json().details.reason).toBe("TTL_EXCEEDS_RECEIVER_LIMIT");
      expect(await reportCount()).toBe(before);
      const first = await observe(key, "60");
      expect(first.statusCode, first.body).toBe(200);
      expect((await verify(first.json().sequence, key)).json()).toEqual(first.json());
      expect((await verify(manual.json().sequence, key)).statusCode).toBe(404);
      setResponse(state(1n, first.json().contentHash));
      expect((await observe(idempotencyKey(), "61")).json().details.reason).toBe("TTL_EXCEEDS_RECEIVER_LIMIT");
      expect(await reportCount()).toBe(before + 1);
    });
  });

  it("rejects unverified destinations without persisting reports or reserving the retry key", async () => {
    const before = await reportCount();
    const check = async (response: Awaited<ReturnType<typeof report>>, reason: string) => {
      expect(response.statusCode, response.body).toBe(503);
      expect(response.json()).toMatchObject({ code: "CRE_RECEIVER_UNAVAILABLE", details: { reason } });
      expect(response.body).not.toContain("rpc-secret");
      expect(await reportCount()).toBe(before);
    };
    expect(loadConfig(testEnv()).creChainRpcUrl).toBeNull();
    await check(await report({ ordered: true, workflowEpoch: "1" }), "RPC_NOT_CONFIGURED");
    await withOrderedRpc(async ({ observe, state, setResponse, calls }) => {
      expect((await observe(idempotencyKey(), "300", "unpublished")).statusCode).toBe(404);
      expect(calls()).toBe(0);
      const key = idempotencyKey();
      const invalidWord = (index: number, value: number) => {
        const valid = state(1n);
        const start = 2 + index * 64;
        return valid.slice(0, start) + value.toString(16).padStart(64, "0") + valid.slice(start + 64);
      };
      const cases: [string, string, number?][] = [
        ["RPC_CHAIN_MISMATCH", state(1n), 97],
        ["STATE_CHAIN_MISMATCH", state(1n, undefined, 97)],
        ["STATE_RECEIVER_MISMATCH", state(1n, undefined, undefined, `0x${"34".repeat(20)}`)],
        ["STATE_RECORD_MISMATCH", state(1n, undefined, undefined, undefined, `0x${"56".repeat(32)}`)],
        ["INVALID_STATE", state(0n)],
        ["INVALID_STATE", invalidWord(4, 0)],
        ["INVALID_STATE", invalidWord(5, 0)],
        ["INVALID_STATE", invalidWord(6, 1)],
        ["INVALID_STATE", invalidWord(6, 86402)],
        ["INVALID_STATE", invalidWord(8, 0)],
        ["INVALID_STATE", invalidWord(8, 6)],
        ["RPC_READ_FAILED", "error"],
        ["EMPTY_RETURN_DATA", "0x"],
        ["INVALID_RETURN_DATA", "0x1234"],
      ];
      for (const [reason, result, chain] of cases) {
        setResponse(result, chain);
        await check(await observe(key), reason);
      }
      setResponse(`0x${"00".repeat(288)}`);
      const retry = await observe(key);
      expect(retry.statusCode, retry.body).toBe(200);
      expect(await reportCount()).toBe(before + 1);
    });
  });

  it("catches up from an empty destination without presenting history as current", async () => {
    await withOrderedRpc(async ({ observe, lookup, state, setResponse, calls }) => {
      const latest = await publishProject(app, fx.sql, { drafter: token, publisher }, fx.projectA);
      expect(latest.statusCode, latest.body).toBe(200);
      versionId = latest.json().id;
      const key = idempotencyKey();
      const first = await delayedHealth(fx.sql, "RAISE EXCEPTION 'unexpected live health read'", () => observe(key));
      expect(first.statusCode, first.body).toBe(200);
      expect(first.json()).toMatchObject({ registryVersion: "1", status: 2 });
      const initialCalls = calls();
      expect(initialCalls).toBeGreaterThan(0);
      setResponse("error");
      const replays = await Promise.all([observe(key), observe(key), observe(key)]);
      for (const replay of replays) expect(replay.json()).toEqual(first.json());
      const changed = await observe(key, "301");
      expect(changed.statusCode).toBe(409);
      expect(changed.json().code).toBe("IDEMPOTENCY_KEY_REUSE");
      expect(calls()).toBe(initialCalls);
      setResponse(state(1n));
      const nextKey = idempotencyKey();
      const mismatch = await observe(nextKey);
      expect(mismatch.statusCode).toBe(503);
      expect(mismatch.json().code).toBe("CRE_COMMITMENT_MISMATCH");
      setResponse(state(1n, first.json().contentHash));
      const next = (await observe(nextKey)).json();
      expect(next.registryVersion).toBe("2");
      setResponse(`0x${"00".repeat(288)}`);
      const gap = await lookup(next.sequence, nextKey);
      expect(gap.statusCode).toBe(503);
      expect(gap.json()).toMatchObject({ code: "CRE_PUBLICATION_GAP", retryable: true });
      setResponse(state(1n, first.json().contentHash));
      expect((await lookup(next.sequence, nextKey)).json()).toEqual(next);
      setResponse(state(2n, next.contentHash));
      const overtaken = await lookup(first.json().sequence, key);
      expect(overtaken.statusCode).toBe(409);
      expect(overtaken.json()).toMatchObject({ code: "CRE_DESTINATION_CHANGED", retryable: false });
      setResponse(state(99n));
      expect((await observe()).statusCode).toBe(503);
    });
  });

  it("serializes simultaneous first observations after different Receiver reads", async () => {
    const first = await withActor(fx.appSql, { subjectId: fx.operatorSubjectA }, async tx =>
      (await tx`SELECT v.content_hash FROM core.registry_entry_versions v JOIN core.registry_entries e ON v.entry_id=e.id
        WHERE e.subject_id=${fx.projectA} AND e.public_key=${publicKey} AND v.version=1`)[0]!);
    const latest = await publishProject(app, fx.sql, { drafter: token, publisher }, fx.projectA);
    expect(latest.statusCode, latest.body).toBe(200);
    versionId = latest.json().id;
    await withOrderedRpc(async ({ observe, state, synchronize }) => {
      const before = await reportCount();
      const key = idempotencyKey();
      synchronize([`0x${"00".repeat(288)}`, state(1n, first.content_hash)]);
      const [a, b] = await Promise.all([observe(key), observe(key)]);
      expect(a.statusCode, a.body).toBe(200);
      expect(b.statusCode, b.body).toBe(200);
      expect(a.body).toBe(b.body);
      expect((await observe(key)).body).toBe(a.body);
      expect(await reportCount()).toBe(before + 1);
    });
  });

  it("reconciles active sequences and preserves revocation across epoch changes", async () => {
    const [latest] = await fx.sql`SELECT version,content_hash FROM core.registry_entry_versions WHERE id=${versionId}`;
    await withOrderedRpc(async ({ observe, state, setResponse, setEpochs }) => {
      const stored = state(BigInt(latest!.version), latest!.content_hash).slice(0, -128);
      const cursor = (sequence: bigint, status: number) =>
        stored + toHex(sequence, { size: 32 }).slice(2) + toHex(status, { size: 32 }).slice(2);
      setResponse(cursor(10000n, 1));
      expect((await observe()).json().sequence).toBe("10001");
      setEpochs(3n, 1n);
      setResponse(cursor(20000n, 1));
      expect((await observe()).json().sequence).toBe("10002");
      setResponse(cursor(20000n, 3));
      const conflict = await observe();
      expect(conflict.statusCode).toBe(503);
      expect(conflict.json().code).toBe("CRE_REVOCATION_MISMATCH");
      setEpochs(3n, 3n);
      setResponse(cursor(2n ** 64n - 1n, 1));
      expect((await observe()).json().code).toBe("CRE_SEQUENCE_OUT_OF_RANGE");
    });
  });

  it("retains revocation during catch-up after another publication supersedes the revoked version", async () => {
    const previousKey = idempotencyKey(), revokedKey = idempotencyKey();
    const original = await orderedLatest(previousKey);
    const prior = original.json();
    const liveKey = idempotencyKey();
    const live = (await orderedLatest(liveKey)).json();
    await fx.sql`UPDATE core.registry_entry_versions SET status='revoked', revoked_at=now() WHERE id=${versionId}`;
    const deadline = new Date(Number(prior.validUntil) * 1000).toISOString();
    await withOrderedRpc(async ({ lookup, calls }) => {
      expect((await lookup(prior.sequence, idempotencyKey())).statusCode).toBe(404);
      const expired = await lookup(prior.sequence, previousKey);
      expect(expired.statusCode).toBe(409);
      expect(expired.json()).toMatchObject({ code: "CRE_OBSERVATION_EXPIRED", retryable: false });
      expect(calls()).toBe(0);
    }, reportClock(fx.appSql, () => deadline, () => deadline));
    const revoked = await delayedHealth(fx.sql, "RAISE EXCEPTION 'unexpected live health read'", () => orderedLatest(revokedKey));
    expect(revoked.statusCode, revoked.body).toBe(200);
    const latest = await publishProject(app, fx.sql, { drafter: token, publisher }, fx.projectA);
    expect(latest.statusCode, latest.body).toBe(200);
    versionId = latest.json().id;
    await withOrderedRpc(async ({ observe, lookup, state, setResponse }) => {
      const key = idempotencyKey();
      const predecessor = BigInt(prior.registryVersion);
      setResponse(state(predecessor, prior.contentHash));
      const next = (await observe(key)).json();
      expect(BigInt(next.registryVersion)).toBe(predecessor + 1n);
      setResponse(state(predecessor));
      expect((await lookup(next.sequence, key)).json().code).toBe("CRE_COMMITMENT_MISMATCH");
      setResponse(state(predecessor, prior.contentHash));
      expect((await lookup(next.sequence, key)).statusCode).toBe(200);
    });
    expect((await verify(prior.sequence, previousKey)).statusCode).toBe(404);
    expect((await verify(live.sequence, liveKey)).statusCode).toBe(404);
    expect((await verify(revoked.json().sequence, revokedKey)).statusCode).toBe(200);
    await withOrderedRpc(async ({ observe, state, setResponse }) => {
      let key = idempotencyKey();
      let historical = await observe(key);
      for (let v = 1n; v < BigInt(prior.registryVersion); v++) {
        expect(historical.json().registryVersion).toBe(String(v));
        setResponse(state(v, historical.json().contentHash));
        key = idempotencyKey();
        historical = await observe(key);
      }
      expect(historical.json()).toMatchObject({ registryVersion: prior.registryVersion, status: 3 });
      expect((await verify(historical.json().sequence, key)).statusCode).toBe(200);
    });
  });

  it("approved ledger health ignores unrelated targets and only its own open review signal blocks it", async () => {
    const previousVersionId = versionId;
    const assessed = await app.inject({ method: "POST", url: `/api/v1/projects/${fx.projectA}/evidence-ledger`,
      headers: { authorization: `Bearer ${token}`, "idempotency-key": idempotencyKey() }, payload: {} });
    expect(assessed.statusCode, assessed.body).toBe(200);
    const published = await publishProject(app, fx.sql, { drafter: token, publisher }, fx.projectA,
      { projection: await projectProjection(fx.sql, fx.projectA, { evidenceLedger: assessed.json().publicProjection }) });
    expect(published.statusCode, published.body).toBe(200); versionId = published.json().id;
    await fx.sql`INSERT INTO core.evidence_stale_signals(id,project_id,target_type,target_id,reason)
      VALUES(${randomUUID()},${fx.otherProjectA},'registry_entry_version',${randomUUID()},'Unrelated project warning')`;
    await fx.sql`INSERT INTO core.evidence_stale_signals(id,project_id,target_type,target_id,reason)
      VALUES(${randomUUID()},${fx.projectA},'registry_entry_version',${previousVersionId},'Old version warning')`;
    await fx.sql`INSERT INTO core.evidence_stale_signals(id,project_id,target_type,target_id,reason)
      VALUES(${randomUUID()},${fx.projectA},'compliance_assessment',${versionId},'Different target namespace')`;
    const current = await report(); expect(current.statusCode, current.body).toBe(200); expect(current.json().status).toBe(1);
    const key = idempotencyKey();
    const snapshot = await orderedLatest(key);
    expect(snapshot.json().status).toBe(1);
    expect((await verify(snapshot.json().sequence, key)).statusCode).toBe(200);
    // Each terminal expiry retires its own key. Keep the health-only control live.
    const expiryKeys = [idempotencyKey(), idempotencyKey()];
    const observations = await Promise.all(expiryKeys.map(execution => orderedLatest(execution)));
    const expectExpiryDuringHealth = async (index: number) => {
      const { sequence, observedAt, validUntil, registryVersion, contentHash } = observations[index]!.json();
      const start = new Date(Number(observedAt) * 1000).toISOString();
      const deadline = new Date(Number(validUntil) * 1000).toISOString();
      let now = start;
      const db = reportClock(fx.appSql, () => {
        // Assessment samples a valid time, then the deadline arrives before it finishes.
        now = deadline;
        return start;
      }, () => now);
      await withOrderedRpc(async ({ lookup, setResponse, state, setEpochs }) => {
        setResponse(state(BigInt(registryVersion), contentHash));
        setEpochs(1n, 0n);
        const expired = await lookup(sequence, expiryKeys[index]!);
        expect(now).toBe(deadline);
        expect(expired.statusCode).toBe(409);
        expect(expired.json()).toMatchObject({ code: "CRE_OBSERVATION_EXPIRED", retryable: false });
      }, db);
    };
    await expectExpiryDuringHealth(0);
    await fx.sql`INSERT INTO core.evidence_stale_signals(id,project_id,target_type,target_id,reason)
      VALUES(${randomUUID()},${fx.projectA},'registry_entry_version',${versionId},'Synthetic source change')`;
    expect((await orderedLatest(key)).json()).toEqual(snapshot.json());
    expect((await verify(snapshot.json().sequence, key)).statusCode).toBe(404);
    await expectExpiryDuringHealth(1);
    const retryKey = idempotencyKey();
    const updated = await orderedLatest(retryKey);
    expect(updated.json().status).toBe(2);
    expect((await verify(updated.json().sequence, retryKey)).statusCode).toBe(200);
    const stale = await report(); expect(stale.statusCode, stale.body).toBe(200); expect(stale.json().status).toBe(2);
    expect(BigInt(stale.json().sequence)).toBeGreaterThan(BigInt(current.json().sequence));
    expect(stale.json().contentHash).toBe(current.json().contentHash);
  });

  it("revocation outranks open review warnings and immutable reports remain project isolated", async () => {
    const expiredKey = idempotencyKey();
    const expired = (await orderedLatest(expiredKey)).json();
    await withOrderedRpc(async rpc => {
      rpc.setTime(toHex(BigInt(expired.validUntil)));
      expect((await rpc.lookup(expired.sequence, expiredKey)).json().code).toBe("CRE_OBSERVATION_EXPIRED");
    });
    const previousKey = idempotencyKey(), revokedKey = idempotencyKey();
    const before = await orderedLatest(previousKey);
    expect((await verify(before.json().sequence, previousKey)).statusCode).toBe(200);
    await withOrderedRpc(async ({ lookup, state, setResponse, duringRead }) => {
      setResponse(state(BigInt(before.json().registryVersion), before.json().contentHash));
      duringRead(async () => {
        await fx.sql`UPDATE core.registry_entry_versions SET status='revoked',revoked_at=now() WHERE id=${versionId}`;
      });
      expect((await lookup(before.json().sequence, previousKey)).statusCode).toBe(404);
    });
    await withOrderedRpc(async rpc => {
      const beforeRead = rpc.calls();
      // The current revocation rejects the snapshot independently of earlier RPC results.
      expect((await rpc.lookup(expired.sequence, expiredKey)).statusCode).toBe(404);
      expect(rpc.calls()).toBe(beforeRead);
    });
    const revoked = await orderedLatest(revokedKey); expect(revoked.statusCode, revoked.body).toBe(200); expect(revoked.json().status).toBe(3);
    expect((await verify(before.json().sequence, previousKey)).statusCode).toBe(404);
    expect((await verify(revoked.json().sequence, revokedKey)).json()).toEqual(revoked.json());
    const foreignRows = await withActor(fx.appSql, { subjectId: fx.operatorSubjectB }, tx => tx`SELECT id FROM core.cre_reports WHERE project_id=${fx.projectA}`);
    expect(foreignRows).toHaveLength(0);
    const [stored] = await fx.sql`SELECT id FROM core.cre_reports WHERE project_id=${fx.projectA} AND report ->> 'sequence'=${revoked.json().sequence}`;
    await expect(fx.sql`UPDATE core.cre_reports SET report='{}' WHERE id=${stored!.id}`).rejects.toThrow();
    await expect(fx.sql`DELETE FROM core.cre_reports WHERE id=${stored!.id}`).rejects.toThrow();
    await expect(fx.sql.begin(async tx => {
      await tx`TRUNCATE core.cre_reports`;
      throw new Error("roll back unexpected truncation");
    })).rejects.toMatchObject({ code: "P0001", message: "core.cre_reports is append-only: TRUNCATE rejected" });
    const mismatched = { ...revoked.json(), sequence: "99999999" };
    await expect(withActor(fx.appSql, { subjectId: fx.operatorSubjectA }, tx => tx`
      INSERT INTO core.cre_reports(sequence,project_id,registry_version_id,report) OVERRIDING SYSTEM VALUE
      VALUES(99999999,${fx.otherProjectA},${versionId},${tx.json(mismatched)})
    `)).rejects.toThrow("CRE report must reference its approved project version");
  });

  it("ignores a masked global activation but rechecks the next project policy", async () => {
    const project = randomUUID();
    const projectKey = `FIX-${project.slice(0, 8)}`;
    await fx.sql`INSERT INTO core.projects(id,project_key,name,host_country_iso3,minerals,owner_organization_id,reference_status)
      VALUES(${project},${projectKey},'Synthetic policy clock','MNG',ARRAY['copper'],${fx.orgA},'synthetic_test_project')`;
    await fx.sql`INSERT INTO audit.events(command,resource_type,resource_id,reason,correlation_id)
      VALUES('dev_demo.started','project',${project},'Synthetic policy clock',${randomUUID()})`;
    const publication = await publishProject(app, fx.sql, { drafter: token, publisher }, project);
    expect(publication.statusCode, publication.body).toBe(200);
    const noon = (Math.floor(Date.now() / 86_400_000) + 2) * 86_400_000 + 43_200_000;
    const add = async (at: number, scope: string | null) => {
      const id = randomUUID(), rule = randomUUID(), proposal = randomUUID();
      const effective = new Date(at);
      const definition = { ruleSetId: rule, version: "1.0.0", gateId: "stage.exploration",
        jurisdictionProfile: "MNG", effectiveFrom: effective.toISOString(), requirements: [] };
      await fx.sql.begin(async tx => {
        await tx`INSERT INTO core.compliance_policy_sets
          (id,project_id,rule_set_id,rule_set_version,gate_id,jurisdiction_profile,effective_from,definition,state)
          VALUES(${id},${scope},${rule},'1.0.0','stage.exploration','MNG',${effective},${tx.json(definition)},'effective')`;
        if (!scope) return;
        await tx`INSERT INTO core.registry_proposals(id,kind,item_key,item_version,payload,rationale,effective_from,proposed_by_subject_id)
          VALUES(${proposal},'policy_set',${rule},1,${tx.json({ definition, projectId: scope })},'Synthetic clock',${effective},${fx.operatorSubjectA})`;
        await tx`UPDATE core.registry_proposals SET state='approved',decided_by_subject_id=${fx.reviewerSubjectA},
          decided_at=now(),decision_reason='Synthetic clock',materialized_id=${id},version=2 WHERE id=${proposal}`;
      });
      return id;
    };
    const active = await add(noon - 60_000, project);
    await add(noon, null);
    const next = await add(noon + 60_000, project);
    for (const [at, winner] of [[noon, active], [noon + 60_000, next]] as const) {
      const selected = await withActor(fx.appSql, { subjectId: fx.operatorSubjectA }, tx =>
        tx`SELECT id FROM core.effective_stage_policy_sets(${project},${new Date(at)}) WHERE gate_id='stage.exploration'`);
      expect(selected).toEqual([{ id: winner }]);
      let time = new Date(at - 1000).toISOString();
      const db = reportClock(fx.appSql, () => time, () => time, () => { time = new Date(at).toISOString(); });
      await withOrderedRpc(async rpc => {
        rpc.setTime(toHex(at / 1000 - 1));
        const key = idempotencyKey();
        const first = (await rpc.observe(key, "300", projectKey, token, "1", project)).json();
        const verify = () => rpc.lookup(first.sequence, key, token, project);
        const checked = await verify();
        if (winner === active) expect(checked.json()).toEqual(first);
        else expect(checked.json()).toMatchObject({ code: "CONCURRENT_REQUEST", retryable: true });
        rpc.setTime(toHex(at / 1000));
        expect((await verify()).json()).toEqual(first);
      }, db);
    }
  });
});
