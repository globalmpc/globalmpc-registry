import type { ActorContext } from "@mpc/db";
import { demoProfiles, publicReviewLimit } from "./dev-demo-profiles.js";
import { upgradeDemoProfile } from "./dev-demo-profile-upgrade.js";
import { DEMO_DOCUMENTS, demoDocumentTitle, demoStage, reviewedDemoDocument } from "./dev-demo-documents.js";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type postgres from "postgres";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { publicLedgerProjection, withActor } from "@mpc/db";
import { hashProjection } from "@mpc/canonical";
import { publicProjection } from "@mpc/api-contract";
import { evidenceKey, quarantineKey, type ObjectStore } from "@mpc/storage";
import type { AppConfig } from "./config.js";
import { requireDeploymentOwner } from "./deploy-authority.js";
import { buildEvidenceSnapshot } from "./services/evidence-snapshot.js";
import { assignReviewer } from "./services/assignment.js";
import { reassessClaim, recomputeGrade, setProvenanceCause } from "./services/claim-state.js";
import { buildTypedData, hashAttestationPayload, newSignatureNonce, uuidToBytes32 } from "./services/attestation-signing.js";
import { resolvePublicationSubject } from "./services/registry-publication.js";
import { loadSchemaActivationEpoch, versionsInForce } from "./services/attestation-basis.js";
import { ensureDemoCoverageDefinitions, seedDemoCoverageSnapshot, type DemoCatalog } from "./dev-demo-coverage.js";
import { lockProjectRestrictions } from "./restrictions.js";

export const DEMO_LIMITATION = "SYNTHETIC DEV DEMO ONLY: simulated review, no real professional approval, official-source confirmation, legal rights or investment assurance.";
// Fixture issuers/credentials cannot back the application's real mining-right claim type.
const scenarios = ["INPUT", "REVIEW", "PUBLIC"] as const;
const stageScenarios = ["STAGE-1", "STAGE-2", "STAGE-3", "STAGE-4", "STAGE-5"] as const;
const documentScenarios = ["DOCUMENTS-1", "DOCUMENTS-3", "DOCUMENTS-5"] as const;
type Scenario = typeof scenarios[number] | typeof stageScenarios[number] | typeof documentScenarios[number];
type Tx = postgres.TransactionSql;
export class DemoSeedError extends Error {}

export function assertDemoEnvironment(environment: string, chainId: string): void {
  if (environment !== "develop" || chainId !== "97") {
    throw new DemoSeedError("Demo seed requires develop on BSC testnet 97");
  }
}

/**
 * Stable fixture identities; never a source of signing keys. `ns` is the seed's namespace
 * ({@link demoNamespace}), so a rerun finds what an earlier run created.
 */
function id(ns: string, name: string): string {
  const hex = createHash("sha256").update(`registry-dev-demo-v1:${ns}:${name}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

async function audit(tx: Tx, project: string, command: string): Promise<void> {
  await tx`INSERT INTO audit.events
    (project_id,effective_role,command,resource_type,resource_id,reason,correlation_id,detail)
    VALUES (${project},'deploy_bound',${command},'project',${project},${DEMO_LIMITATION},${randomUUID()},
      '{"synthetic":true,"seedVersion":"1","humanApproval":false}')`;
}

async function assertPristinePartial(tx: Tx, ns: string, project: string, owner: string, scenario: Scenario): Promise<void> {
  // Lock the parent before inspecting children; normal child inserts take its FK key-share
  // lock. Restriction writers also share this advisory lock, as in the publication route.
  const [row] = await tx`SELECT * FROM core.projects WHERE id=${project} FOR UPDATE`;
  if (!row || row.version !== 1 || row.lifecycle_state !== 'draft' || row.owner_organization_id !== owner ||
      row.reference_status !== 'synthetic_test_project' || row.host_country_iso3 !== 'MNG' || row.minerals.length !== 1 ||
      !((row.name === demoProfiles[scenario].name && row.minerals[0] === demoProfiles[scenario].mineral) ||
        (row.name === `SYNTHETIC DEMO — ${scenario.toLowerCase()}` && row.minerals[0] === "copper"))) {
    throw new DemoSeedError("Incomplete demo was edited; seed stopped without replacing it");
  }
  await lockProjectRestrictions(tx, project);
  const [activity] = await tx<{ changed: boolean }[]>`SELECT
    EXISTS(SELECT 1 FROM core.claims WHERE project_id=${project}) OR
    EXISTS(SELECT 1 FROM core.artifacts WHERE project_id=${project}) OR
    EXISTS(SELECT 1 FROM core.source_receipts WHERE project_id=${project}) OR
    EXISTS(SELECT 1 FROM core.project_fact_versions WHERE project_id=${project}) OR
    EXISTS(SELECT 1 FROM core.disclosure_restrictions WHERE project_id=${project}) OR
    EXISTS(SELECT 1 FROM core.object_uploads WHERE project_id=${project} AND NOT (id=ANY(${[id(ns, `${scenario}:upload`), ...(scenario.startsWith("DOCUMENTS-") ? DEMO_DOCUMENTS.slice(1).map(([key]) => id(ns, `${scenario}:${key}:upload`)) : [])]}::uuid[])))
    AS changed`;
  if (activity?.changed) throw new DemoSeedError("Incomplete demo has user activity or restrictions; seed stopped without replacing it");
}

/**
 * The namespace fixture identities and project keys are derived from. Seeds before 0169 used
 * the id of the deployment's only tenant; it is read back from a project they created, so a
 * rerun recognises those projects instead of adding a second set. A Registry seeded afresh uses
 * `registry`.
 */
async function demoNamespace(sql: postgres.Sql): Promise<string> {
  const [earlier] = await sql<{ ns: string }[]>`SELECT substring(project_key FROM ${"^DEMO-V1-INPUT-(.+)$"}) AS ns
    FROM core.projects WHERE reference_status='synthetic_test_project' AND project_key LIKE 'DEMO-V1-INPUT-%'
    ORDER BY created_at, id LIMIT 1`;
  return earlier?.ns ?? "registry";
}

export interface DemoOptions {
  environment: string;
  chainId: string;
  ownerOrganizationName?: string;
  includeStageProjects?: boolean;
  includeDocumentProjects?: boolean;
  scanTimeoutMs?: number;
  pollIntervalMs?: number;
}

/** Add only absent scenarios. No login credentials, roles, sessions or authenticators are provisioned. */
export async function seedDevDemo(sql: postgres.Sql, store: ObjectStore, options: DemoOptions): Promise<{ created: string[]; skipped: string[]; assessed: string[]; updatedProfiles: string[] }> {
  assertDemoEnvironment(options.environment, options.chainId);
  await requireDeploymentOwner(sql);
  const connection = await sql.reserve();
  const lock = "dev-demo-v1";
  try {
    // A session lock keeps concurrent deploys apart without hiding quarantined rows from workers.
    await connection`SELECT pg_advisory_lock(hashtextextended(${lock},0))`;
    const owners = await (options.ownerOrganizationName
      ? sql<{ id: string }[]>`SELECT id FROM core.organizations WHERE legal_name=${options.ownerOrganizationName}`
      : sql<{ id: string }[]>`SELECT DISTINCT o.id FROM core.organizations o
          JOIN core.role_bindings r ON r.organization_id=o.id
          WHERE r.role='administrator' AND r.revoked_at IS NULL`);
    if (owners.length !== 1) throw new DemoSeedError("Demo owner is missing or ambiguous; configure DEMO_OWNER_ORGANIZATION_NAME");
    // Prefer the owner's administrator. A Registry administrator without an affiliation
    // can act for an explicitly selected owner, but cannot identify one by inference.
    const [administrator] = await sql<{ subject_id: string }[]>`SELECT b.subject_id FROM core.role_bindings b
      JOIN core.subjects s ON s.id=b.subject_id
      WHERE b.role='administrator' AND b.revoked_at IS NULL AND s.suspended_at IS NULL
        AND (b.organization_id=${owners[0]!.id} OR
          (${Boolean(options.ownerOrganizationName)} AND b.organization_id IS NULL
           AND b.scope_kind='registry' AND b.project_id IS NULL AND b.jurisdiction IS NULL))
      ORDER BY b.organization_id IS NULL, b.granted_at, b.id LIMIT 1`;
    if (!administrator) throw new DemoSeedError("Demo owner has no live administrator; bootstrap one first");
    const actor: ActorContext = { subjectId: administrator.subject_id };
    const ns = await demoNamespace(sql);
    const result = { created: [] as string[], skipped: [] as string[], assessed: [] as string[], updatedProfiles: [] as string[] };
    for (const scenario of [...scenarios, ...(options.includeStageProjects ? stageScenarios : []), ...(options.includeDocumentProjects ? documentScenarios : [])]) {
      const profile = demoProfiles[scenario];
      const projectId = id(ns, scenario);
      const projectKey = `DEMO-V1-${scenario}-${ns}`;
      const state = await readDemoState(sql, actor, ns, projectId, projectKey, owners[0]!.id, scenario);
      if (state === "done") {
        const updated = await withActor(sql, actor, async tx => {
          await ensureDemoCoverageDefinitions(tx, ns, projectId, scenario, DEMO_LIMITATION, name => id(ns, `${scenario}:${name}`), demoStage(scenario));
          const changed = await upgradeDemoProfile(tx, ns, owners[0]!.id, scenario, projectId, id(ns, `${scenario}:version`), DEMO_LIMITATION);
          if (changed) await audit(tx, projectId, "dev_demo.profile_updated");
          if (await seedDemoCoverageSnapshot(tx, ns, projectId, DEMO_LIMITATION)) result.assessed.push(projectKey);
          return changed;
        });
        if (updated) result.updatedProfiles.push(projectKey);
        else result.skipped.push(projectKey);
        continue;
      }
      const uploadId = id(ns, `${scenario}:upload`);
      if (state === "new") {
        const object = scenario === "INPUT" ? null : await store.put(quarantineKey(uploadId),
          Buffer.from(`${profile.name} — Exploration licence\n${profile.focus}.\nRegistry reference: ${projectKey}\n${DEMO_LIMITATION}\n`), "text/plain");
        await withActor(sql, actor, async tx => {
          await tx`INSERT INTO core.projects (id,project_key,name,host_country_iso3,minerals,reference_status,owner_organization_id)
            VALUES (${projectId},${projectKey},${profile.name},'MNG',${[profile.mineral]}::text[],'synthetic_test_project',${owners[0]!.id})`;
          await audit(tx, projectId, "dev_demo.started");
          if (object) await tx`INSERT INTO core.object_uploads
            (id,project_id,object_key,content_hash,byte_size,content_type,original_filename,sensitivity,state)
            VALUES (${uploadId},${projectId},${object.key},${object.contentHash},${object.byteSize},'text/plain',${`${profile.name} — Exploration licence.txt`},'public','quarantined')`;
        });
      }
      if (scenario.startsWith("DOCUMENTS-")) {
        for (const [key, category] of DEMO_DOCUMENTS.slice(1)) {
          const label = demoDocumentTitle(scenario, key, category);
          const extraId = id(ns, `${scenario}:${key}:upload`);
          const exists = await withActor(sql, actor, async tx => (await tx`SELECT id FROM core.object_uploads WHERE id=${extraId}`).length > 0);
          if (exists) continue;
          const object = await store.put(quarantineKey(extraId), Buffer.from(`${profile.name} — ${label}\nProject scope: ${profile.focus}.\nDocument reference: ${projectKey}/${key}\n${DEMO_LIMITATION}\n`), "text/plain");
          await withActor(sql, actor, async tx => {
            await assertPristinePartial(tx, ns, projectId, owners[0]!.id, scenario);
            await tx`INSERT INTO core.object_uploads(id,project_id,object_key,content_hash,byte_size,content_type,original_filename,sensitivity,state)
              VALUES(${extraId},${projectId},${object.key},${object.contentHash},${object.byteSize},'text/plain',${`${profile.name} — ${label}.txt`},'public','quarantined')`;
          });
        }
      }
      if (scenario !== "INPUT") {
        await waitForDemoScan(sql, actor, projectId, projectKey, options);
        await copyDemoEvidence(sql, store, actor, ns, projectId, owners[0]!.id, scenario, uploadId);
      }
      await withActor(sql, actor, async tx => {
        await assertPristinePartial(tx, ns, projectId, owners[0]!.id, scenario);
        // A deployment may have stopped after creating a legacy project and before scanning.
        await tx`UPDATE core.projects SET name=${profile.name},minerals=${[profile.mineral]}::text[]
          WHERE id=${projectId} AND name=${`SYNTHETIC DEMO — ${scenario.toLowerCase()}`}`;
        // The scan is a live worker result. Check it again under a row lock before promotion.
        const catalog = await ensureDemoCoverageDefinitions(tx, ns, projectId, scenario, DEMO_LIMITATION, name => id(ns, `${scenario}:${name}`), demoStage(scenario));
        if (scenario.startsWith("DOCUMENTS-")) {
          for (const [key, , gate] of DEMO_DOCUMENTS.slice(1)) {
            const claimType = `${catalog.claimType}_${key}`;
            const [definition] = await tx<{id:string}[]>`SELECT id FROM core.claim_types WHERE project_id=${projectId} AND claim_type=${claimType}`;
            await finishEvidence(tx, ns, projectId, id(ns, `${scenario}:${key}:upload`), `${scenario}:${key}`, {id:definition!.id,claimType}, false, reviewedDemoDocument(scenario, gate));
          }
        }
        const assessed = scenario === "INPUT"
          ? await seedDemoCoverageSnapshot(tx, ns, projectId, DEMO_LIMITATION)
          : await finishEvidence(tx, ns, projectId, uploadId, scenario, catalog);
        if (assessed) result.assessed.push(projectKey);
        await audit(tx, projectId, "dev_demo.completed");
      });
      result.created.push(projectKey);
    }
    return result;
  } finally {
    try { await connection`SELECT pg_advisory_unlock(hashtextextended(${lock},0))`; }
    finally { connection.release(); }
  }
}

async function readDemoState(
  sql: postgres.Sql, actor: ActorContext, ns: string, projectId: string, projectKey: string, ownerId: string, scenario: Scenario,
) {
  return withActor(sql, actor, async tx => {
    const [done] = await tx`SELECT 1 FROM audit.events WHERE resource_id=${projectId} AND command='dev_demo.completed'`;
    if (done) return "done";
    const existing = await tx`SELECT id,reference_status,owner_organization_id FROM core.projects
      WHERE (id=${projectId} OR project_key=${projectKey})`;
    const [started] = await tx`SELECT 1 FROM audit.events WHERE resource_id=${projectId} AND command='dev_demo.started'`;
    if (existing.length) {
      if (!started || existing.length !== 1 || existing[0]!.id !== projectId ||
          existing[0]!.reference_status !== "synthetic_test_project" || existing[0]!.owner_organization_id !== ownerId) {
        throw new DemoSeedError(`Demo identity collision or edited incomplete scenario: ${projectKey}`);
      }
      await assertPristinePartial(tx, ns, projectId, ownerId, scenario);
      return "resume";
    }
    return "new";
  });
}

async function waitForDemoScan(
  sql: postgres.Sql, actor: ActorContext, projectId: string, projectKey: string, options: DemoOptions,
) {
  const deadline = Date.now() + (options.scanTimeoutMs ?? 180_000);
  for (;;) {
    const upload = await withActor(sql, actor, async tx => {
      const rows = await tx<{ state: string }[]>`SELECT state FROM core.object_uploads
        WHERE project_id=${projectId}`;
      if (rows.length === 0) throw new DemoSeedError(`Demo upload missing: ${projectKey}`);
      return { state: rows.some(row => row.state !== "scanned_clean" && row.state !== "quarantined") ? "failed" : rows.every(row => row.state === "scanned_clean") ? "scanned_clean" : "quarantined" };
    });
    if (upload.state === "scanned_clean") break;
    if (upload.state !== "quarantined") throw new DemoSeedError(`Demo upload did not pass scanning: ${projectKey}`);
    if (Date.now() >= deadline) throw new DemoSeedError(`Demo scan timeout: ${projectKey}; rerun to resume`);
    await delay(options.pollIntervalMs ?? 2000);
  }
}

async function copyDemoEvidence(
  sql: postgres.Sql, store: ObjectStore, actor: ActorContext, ns: string, projectId: string, ownerId: string, scenario: Scenario, uploadId: string,
) {
  // Read clean sources in a transaction, then copy outside it.
  const documents = scenario.startsWith("DOCUMENTS-")
    ? DEMO_DOCUMENTS.map(([key], index) => ({ upload: index === 0 ? uploadId : id(ns, `${scenario}:${key}:upload`), namespace: index === 0 ? scenario : `${scenario}:${key}` }))
    : [{upload: uploadId, namespace: scenario}];
  const sources = await withActor(sql, actor, async tx => {
    await assertPristinePartial(tx, ns, projectId, ownerId, scenario);
    const rows = await tx<{id:string;state:string;object_key:string}[]>`SELECT id,state,object_key FROM core.object_uploads WHERE project_id=${projectId}`;
    return documents.map(document => {
      const source = rows.find(row => row.id === document.upload);
      if (source?.state !== "scanned_clean") throw new DemoSeedError("Demo evidence requires an actual clean scan");
      return {key:source.object_key, namespace:document.namespace};
    });
  });
  for (const source of sources) {
    await store.copy(source.key, evidenceKey(id(ns, `${source.namespace}:artifact`)));
  }
}

async function finishEvidence(tx: Tx, ns: string, project: string, uploadId: string, scenario: string, catalog: DemoCatalog, finalize = true, reviewed = true): Promise<boolean> {
  const claimType = catalog.claimType;
  const [clock] = await tx<{ at: Date }[]>`SELECT now() AS at`;
  const credentialIssuedAt = new Date(clock!.at.getTime()-86400_000);
  const [upload] = await tx<{ state: string; object_key: string; content_hash: string; original_filename: string }[]>`
    SELECT state,object_key,content_hash,original_filename FROM core.object_uploads WHERE id=${uploadId} FOR UPDATE`;
  if (upload?.state !== "scanned_clean") throw new DemoSeedError("Demo evidence requires an actual clean scan");
  const documentTitle = upload.original_filename.replace(/\.txt$/, "");
  const artifact = id(ns, `${scenario}:artifact`);
  // Object copy was prepared before this transaction; the locked clean-scan check remains authoritative.
  await tx`INSERT INTO core.artifacts(id,project_id,kind,content_hash,object_key,sensitivity)
    VALUES (${artifact},${project},'raw_source',${upload.content_hash},${evidenceKey(artifact)},'public')`;
  await tx`UPDATE core.object_uploads SET state='promoted',promoted_artifact_id=${artifact},version=version+1 WHERE id=${uploadId}`;
  const reviewer = id(ns, `${scenario}:reviewer`);
  const proposer = id(ns, `${scenario}:proposer`);
  const approver = id(ns, `${scenario}:approver`);
  const organization = id(ns, `${scenario}:review-organization`);
  const issuer = id(ns, `${scenario}:issuer`);
  const credential = id(ns, `${scenario}:credential`);
  const schema = id(ns, `${scenario}:schema`);
  await tx`INSERT INTO core.organizations(id,legal_name,jurisdiction)
    VALUES (${organization},${`SYNTHETIC DEMO ${scenario} reviewer`},'MNG')`;
  for (const [subject, name] of [[reviewer, "reviewer"], [proposer, "proposer"], [approver, "approver"]] as const) {
    await tx`INSERT INTO core.subjects(id,kind,display_name)
      VALUES (${subject},'person',${`SYNTHETIC DEMO ${scenario} ${name} (fixture, no login)`})`;
  }
  // This pristine upload was generated by this fixture, never by a human account.
  await tx`UPDATE core.object_uploads SET uploaded_by=${proposer} WHERE id=${uploadId} AND uploaded_by IS NULL`;
  const claim = id(ns, `${scenario}:claim`);
  await tx`INSERT INTO core.claims(id,project_id,claim_type,value_text,source_coordinate,evidence_tier,as_of,submitted_by,catalog_entry_id,catalog_version,structured_values,document_upload_ids)
    VALUES (${claim},${project},${claimType},${documentTitle},
      ${tx.json({reference:upload.original_filename})},'P1',current_date,${proposer},${catalog.id},1,${tx.json({reference:documentTitle})},${[uploadId]}::uuid[])`;
  await tx`INSERT INTO core.lineage_edges(id,from_id,to_id,relation_type)
    VALUES (${randomUUID()},${artifact},${claim},'supports')`;
  await setProvenanceCause(tx, "dev_demo.synthetic_fixture", null);
  await recomputeGrade(tx, claim);
  if (!reviewed) return false;
  await tx`INSERT INTO core.authorities(id,name,jurisdiction,proves,does_not_prove,recognized_scope,verification_method,public_disclosure_level,valid_from,state)
    VALUES (${issuer},${`SYNTHETIC DEMO ${scenario} issuer`},'MNG',ARRAY['synthetic_review'],ARRAY['real_professional_accreditation','official_mining_rights'],
      ${[claimType]}::text[],'synthetic_fixture_only','public',current_date-1,'accepted')`;
  await tx`INSERT INTO core.credentials(id,subject_id,organization_id,issuer_reference,issuer_authority_id,credential_type,credential_scope,jurisdiction,issued_at,current_status)
    VALUES (${credential},${reviewer},${organization},${`SYNTHETIC-DEMO-${scenario}`},${issuer},'competent_person',${[claimType]}::text[],ARRAY['MNG'],${credentialIssuedAt},'valid')`;
  await tx`INSERT INTO core.attestation_schemas(id,schema_key,schema_version,attestation_type,required_evidence,accepted_authority_types,mandatory_limitations,jurisdiction_profile,state)
    VALUES (${schema},${`dev-demo-v1-${scenario.toLowerCase()}`},'1','professional_signoff',${[claimType]}::text[],ARRAY['synthetic_fixture_only'],${[DEMO_LIMITATION]}::text[],'MNG','active')`;
  // Retain explicit fixture proposal histories even for a table owner without BYPASSRLS.
  for (const [kind, materialized, key, payload] of [
    ["credential", credential, `${reviewer}/SYNTHETIC-DEMO-${scenario}`, {
      subjectId: reviewer, issuerReference: `SYNTHETIC-DEMO-${scenario}`, issuerAuthorityId: issuer,
      credentialType: "competent_person", credentialScope: [claimType], jurisdiction: ["MNG"],
      organizationId: organization, issuedAt: credentialIssuedAt.toISOString(), expiresAt: null,
    }],
    ["attestation_schema", schema, `dev-demo-v1-${scenario.toLowerCase()}`, {
      schemaKey: `dev-demo-v1-${scenario.toLowerCase()}`, schemaVersion: "1", attestationType: "professional_signoff",
      requiredEvidence: [claimType], acceptedAuthorityTypes: ["synthetic_fixture_only"],
      mandatoryLimitations: [DEMO_LIMITATION], jurisdictionProfile: "MNG", effectiveFrom: clock!.at.toISOString(),
    }],
  ] as const) {
    const proposal = randomUUID();
    await tx`INSERT INTO core.registry_proposals(id,kind,item_key,item_version,payload,rationale,effective_from,proposed_by_subject_id)
      VALUES (${proposal},${kind},${key},1,${tx.json(payload as never)},${DEMO_LIMITATION},${kind === 'credential' ? credentialIssuedAt : clock!.at},${proposer})`;
    await tx`UPDATE core.registry_proposals SET state='approved',decided_by_subject_id=${approver},decided_at=now(),
      decision_reason=${DEMO_LIMITATION},materialized_id=${materialized},version=2 WHERE id=${proposal}`;
  }
  const snapshot = await buildEvidenceSnapshot(tx, project, [claim], { effectiveReceipts: true });
  const caseId = id(ns, `${scenario}:case`);
  await tx`INSERT INTO core.verification_cases(id,project_id,schema_id,state,evidence_snapshot_hash,evidence_snapshot)
    VALUES (${caseId},${project},${schema},'assigned',${snapshot.hash},${tx.json(snapshot.manifest)})`;
  await tx`INSERT INTO core.verification_case_claims(case_id,claim_id) VALUES (${caseId},${claim})`;
  const assignment = await assignReviewer(tx, { caseId, projectId: project,
    claimIds: [claim], reviewerSubjectId: reviewer, credentialId: credential, conflictStatus: "none", assignerSubjectId: proposer });
  const attestation = id(ns, `${scenario}:attestation`);
  const payload = { findings: [{ result: `Reviewed document reference: ${documentTitle}` }], citations: [{ document: uploadId }], limitations: DEMO_LIMITATION, claimScope: [claim] };
  const payloadHash = hashAttestationPayload(payload);
  const account = privateKeyToAccount(generatePrivateKey());
  await tx`INSERT INTO core.wallet_identities(id,subject_id,wallet_address,chain_id,assurance_level,bound_at)
    VALUES (${randomUUID()},${reviewer},${account.address.toLowerCase()},97,'wallet_only',now())`;
  const issuedAt = BigInt(Math.floor(clock!.at.getTime() / 1000));
  const nonce = newSignatureNonce();
  const message = { attestationId: uuidToBytes32(attestation), schemaId: uuidToBytes32(schema), schemaVersion: 1,
    evidenceSnapshotHash: snapshot.hash, assignmentId: uuidToBytes32(assignment.id), credentialId: uuidToBytes32(credential),
    payloadHash, issuedAt, expiresAt: issuedAt + 600n, nonce };
  const signature = await account.signTypedData(buildTypedData({ chainId: 97 } as AppConfig, message));
  const versions = await versionsInForce(tx, schema, project);
  const schemaEpoch = await loadSchemaActivationEpoch(tx, schema);
  await tx`INSERT INTO core.verification_attestations(id,case_id,assignment_id,credential_id,schema_id,attestation_type,claim_scope,evidence_snapshot_hash,
    findings,citations,limitations,credential_status_snapshot,method_version,policy_version,payload_hash,signature,signer_wallet_address,signed_at,state,schema_activation_epoch)
    VALUES (${attestation},${caseId},${assignment.id},${credential},${schema},'professional_signoff',${[claim]}::uuid[],${snapshot.hash},
      ${tx.json(payload.findings)},${tx.json(payload.citations)},${DEMO_LIMITATION},'{"synthetic":true,"statusAtSigning":"valid","validAtAttestationTime":true}',
      ${versions.methodVersion},${versions.policyVersion},${payloadHash},${signature},${account.address.toLowerCase()},now(),'signed',${schemaEpoch}::bigint)`;
  await tx`INSERT INTO core.attestation_signature_requests(id,attestation_id,nonce,evidence_snapshot_hash,payload_hash,issued_at,expires_at,consumed_at)
    VALUES (${randomUUID()},${attestation},${nonce},${snapshot.hash},${payloadHash},${new Date(Number(issuedAt)*1000)},${new Date(Number(issuedAt+600n)*1000)},now())`;
  await tx`UPDATE core.verification_cases SET state='signed' WHERE id=${caseId}`;
  await reassessClaim(tx, claim);
  if (!finalize) return false;
  const coverage = await seedDemoCoverageSnapshot(tx, ns, project, DEMO_LIMITATION);
  if (!coverage) throw new DemoSeedError("Fresh demo coverage already exists");
  if (scenario === "PUBLIC" || (scenario.startsWith("STAGE-") || scenario.startsWith("DOCUMENTS-"))) {
    const subject = await resolvePublicationSubject(tx, "project", project);
    const projection = publicProjection.parse({ ...subject.identity, status: subject.publishedStatus, version: "1", asOf: new Date().toISOString(),
      sourceAge: null, staleStatus: "unknown", limitations: [publicReviewLimit], legalEffect: "none", disclaimerCodes: ["VERIFICATION_IS_NOT_GUARANTEE"], evidenceLedger: publicLedgerProjection(coverage) });
    const entry = id(ns, `${scenario}:registry`);
    await tx`INSERT INTO core.registry_entries(id,registry_type,subject_id,public_key)
      VALUES (${entry},'project',${project},${subject.publicKey})`;
    await tx`INSERT INTO core.registry_entry_versions(id,entry_id,version,status,public_projection,content_hash,source_snapshot_hash,policy_version,schema_version,published_at)
      VALUES (${id(ns, `${scenario}:version`)},${entry},1,'published',${tx.json(projection as never)},${hashProjection(projection as never)},
        ${subject.sourceSnapshotHash},'synthetic-demo-v1','project-registry-1',now())`;
    const moved = await tx`UPDATE core.projects SET lifecycle_state='registered',version=version+1,updated_at=now()
      WHERE id=${project} AND lifecycle_state='draft' RETURNING id`;
    if (moved.length) await tx`INSERT INTO core.project_lifecycle_transitions(project_id,from_state,to_state,reason)
      VALUES (${project},'draft','registered',${DEMO_LIMITATION})`;
    // This is explicitly a fixture publication, never an attributed human approval.
    await audit(tx, project, "dev_demo.synthetic_publication");
  }
  return true;
}
