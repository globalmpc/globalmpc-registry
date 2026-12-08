import { freezeReviewBundle } from "../services/review-commitment.js";
import { authorizedProjectLookup } from "../services/authorized-project-lookup.js";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type postgres from "postgres";
import { z } from "zod";
import { withActor } from "@mpc/db";
import { hashProjection, verifyMerkleProof, type Hex } from "@mpc/canonical";
import { checkPublishable, isPublicField, sameChainEnvironment } from "@mpc/domain";
import {
  administratorDraftEligibility,
  administratorPublicKey,
  ADMINISTRATOR_PUBLICATION_POLICY,
  ADMINISTRATOR_PUBLICATION_SCHEMA,
  createProjectAnchorBatchRequest,
  PROOF_DOES_NOT_PROVE,
  PROOF_PROVES,
  publicProjection,
  publicRegistryListQuery,
  publishRegistryDraftRequest,
} from "@mpc/api-contract";
import type { AppConfig } from "../config.js";
import { badRequest, conflict, forbidden, notFound, unavailable, unprocessable } from "../errors.js";
import { capRows } from "../list-window.js";
import {
  assertAuthorized,
  sessionFacts,
  registryResource,
  projectResource,
} from "../plugins/authorize.js";
import { hashRequest, withIdempotency } from "../plugins/idempotency.js";
import { recordAudit } from "../audit.js";
import { enqueueEvent } from "../outbox.js";
import { assertActionNotRestricted } from "../restrictions.js";
import {
  assertVersionMatches,
  etagOf,
  requireIfMatch,
  requireMutationContext,
  requireReadContext,
} from "./shared.js";
import { buildAnchorBatch, buildInclusionProof } from "../services/anchor-batch.js";
import {
  type PublicationSubject,
  projectionMismatches,
  resolvePublicationSubject,
  registrySubjectProjectId,
  assertEvidenceLedgerProjection,
  lockEvidenceLedgerPublicationInputs,
} from "../services/registry-publication.js";
import {
  type DraftRow,
  lockDraft,
  draftPublicationTarget,
  parseBody,
  registerRegistryDraftRoutes,
  safeguardsOf,
  subjectOf,
} from "./registry-drafts.js";

/**
 * Registry publication and public lookup — spec 02 §2.8, 05 §5.6·§5.7·§5.9, 07 §7.2, 08 §8.11.
 *
 * What this route guarantees:
 *
 * - Publication takes two steps. A reviewer can publish another person’s draft. A scoped
 *   administrator can publish their own project draft without personal identifiers.
 * - What the server can know is not taken from the client: the evidence snapshot hash, the
 *   commercial-reuse status of the sources, the subject's identity and lifecycle.
 * - Publication is rejected if any field is outside the allowlist (AC-22).
 * - Natural-person identifiers are public only when all five safeguards are on record (AC-32).
 * - A published version cannot be overwritten. Revoke is a new state, not a deletion.
 * - Public routes are unauthenticated and return only published versions.
 * - An inclusion proof is returned with what it does **not** prove (AC-23).
 */

/**
 * Cap on the anchor batch list.
 *
 * A flag rather than pages: the screen polls every five seconds and is about recent batches.
 * Past the cap the response says `truncated`, because an older batch that needs attention would
 * otherwise vanish from the screen without a trace.
 */
const ANCHOR_BATCH_LIST_LIMIT = 100;

/** One wording for a taken key, whoever holds it. */
const REGISTRY_KEY_TAKEN_MESSAGE = "This public key belongs to another subject";

function isRegistryKeyViolation(caught: unknown): boolean {
  const error = caught as { code?: unknown; constraint_name?: unknown } | null;
  return (
    error?.code === "23505" &&
    error.constraint_name === "registry_entries_registry_type_public_key_key"
  );
}

/** Revalidate the draft under the publication transaction and preserve its lock order. */
async function validatePublicationDraft(
  tx: postgres.TransactionSql,
  draft: DraftRow,
  ownDraft: boolean,
  publisher: string | null,
  personIdentifierPublicationApproved: boolean,
): Promise<PublicationSubject> {
  const publicationDraft = {
    administratorPublicationPrepared: draft.administrator_publication_prepared,
    registryType: draft.registry_type,
    containsPersonLevelIdentifier: draft.contains_person_level_identifier,
    proposedAt: draft.proposed_at.toISOString(),
    projection: draft.projection,
  };
  if (ownDraft && (administratorDraftEligibility(publicationDraft) !== "eligible"
    || draft.public_key !== administratorPublicKey(draft.subject_id)
    || draft.policy_version !== ADMINISTRATOR_PUBLICATION_POLICY
    || draft.schema_version !== ADMINISTRATOR_PUBLICATION_SCHEMA)) {
    throw unprocessable(
      "REGISTRY_DRAFT_SELF_PUBLICATION",
      "This draft must be published by a different reviewer",
    );
  }

  /**
   * The draft is re-checked against the subject as it is **now**.
   *
   * Between drafting and publishing, evidence can be added, a source's terms can change
   * and the project can be suspended. Publishing a stale draft would put an outdated
   * statement in the public record.
   */
  if (draft.projection["evidenceLedger"] !== undefined) {
    await lockEvidenceLedgerPublicationInputs(tx, draft.subject_id);
  }
  // The project's lifecycle becomes the published status. Locked here, in the same order
  // as lifecycle transitions, so a suspension cannot commit between reading and writing it.
  if (draft.registry_type === "project") {
    await tx`
      SELECT 1 FROM core.projects
      WHERE id = ${draft.subject_id}
      FOR UPDATE
    `;
  }
  const subject = await resolvePublicationSubject(
    tx,
    draft.registry_type,
    draft.subject_id,
  );
  // A blackout on the project blocks publication (11 §11.12) whatever the registry: a
  // verification entry is about an attestation in that project.
  await assertActionNotRestricted(
    tx,
    subject.projectId,
    "registry.publish",
    publisher,
  );
  if (ownDraft && (subject.projectVersion === undefined || administratorDraftEligibility(publicationDraft, {
    version: subject.projectVersion, publicationStatus: subject.publishedStatus,
  }) === "stale")) {
    throw conflict(
      "REGISTRY_DRAFT_STALE",
      "The project changed since this draft was made. Discard it and draft again",
    );
  }
  assertDraftStillPublishable(draft, subject, personIdentifierPublicationApproved);
  await assertEvidenceLedgerProjection(
    tx, draft.registry_type, subject.projectId, draft.projection, new Date(),
  );
  return subject;
}

/** Record the decision under the same transaction and actor as the public version. */
async function recordPublishedDraft(
  tx: postgres.TransactionSql,
  options: {
    draftId: string;
    publisher: string;
    versionId: string;
    personIdentifierPublicationApproved: boolean;
    administratorSessionId: string | null;
  },
): Promise<void> {
  const { draftId, publisher, versionId, personIdentifierPublicationApproved, administratorSessionId } = options;
  if (administratorSessionId !== null) {
    await tx`SELECT set_config('app.registry_publication_session_id', ${administratorSessionId}, true)`;
  }

  try {
    await tx`
      UPDATE core.registry_publication_drafts
      SET state = 'published', decided_by_subject_id = ${publisher}, decided_at = now(),
          person_identifier_publication_approved = ${personIdentifierPublicationApproved},
          entry_version_id = ${versionId}, version = version + 1
      WHERE id = ${draftId}
    `;
  } catch (error) {
    const failure = error as { code?: string; constraint_name?: string } | null;
    if (failure?.code === "23514" && failure.constraint_name === "registry_draft_solo_projection") {
      throw unprocessable("REGISTRY_DRAFT_SELF_PUBLICATION", "This draft requires independent publication");
    }
    if (failure?.code === "23514" && failure.constraint_name === "registry_draft_two_person") {
      throw forbidden(
        "ADMINISTRATOR_PUBLICATION_NOT_ALLOWED",
        "This session can no longer publish the draft. Refresh and check your access",
      );
    }
    throw error;
  }
}

export async function registerRegistryRoutes(
  app: FastifyInstance,
  sql: postgres.Sql,
  config: AppConfig,
): Promise<void> {
  // --- Draft (step 1) ----------------------------------------------------

  await registerRegistryDraftRoutes(app, sql);

  // --- Publish (step 2) --------------------------------------------------

  app.get<{Params:{id:string}}>("/api/v1/registry-entries/versions/:id/review-bundle", async (request,reply) => {
    reply.header("Cache-Control","private, no-store");
    const {session,actor}=requireReadContext(request);
    if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(request.params.id))throw notFound("Review bundle not available for this version");
    return withActor(sql, actor,async tx=>{
      const stored=await authorizedProjectLookup(session,"registry.read",async()=>{
        const [row]=await tx<{project_id:string;bundle:unknown;bundle_hash:string;public_projection:unknown;leaf_payload:unknown;id:string;registry_type:"project"|"verification"|"asset";subject_id:string;version:number;status:"published"|"revoked"|"superseded";content_hash:string;policy_version:string;schema_version:string;serialization_version:string}[]>`
          SELECT b.project_id,b.bundle,b.bundle_hash,v.*,e.registry_type,e.subject_id,l.leaf_payload
          FROM core.registry_review_bundles b JOIN core.registry_entry_versions v ON v.id=b.entry_version_id
          JOIN core.registry_entries e ON e.id=v.entry_id
          LEFT JOIN chain.anchor_batch_leaves l ON l.entry_version_id=v.id
          WHERE b.entry_version_id=${request.params.id}::uuid`;
        if(!row) throw notFound("Review bundle not available for this version");
        return row;
      },row=>row.project_id);
      assertAuthorized(session,"registry.read",projectResource(stored.project_id,{sensitivity:"restricted"}),sessionFacts(session));
      return {entryVersionId:stored.id,bundle:stored.bundle,bundleHash:stored.bundle_hash,projection:stored.public_projection,
        leaf:stored.leaf_payload ?? {registryType:stored.registry_type,entryVersionId:stored.id,subjectId:stored.subject_id,version:String(stored.version),status:stored.status,
          contentHash:stored.content_hash,policyVersion:stored.policy_version,schemaVersion:stored.schema_version,serializationVersion:stored.serialization_version}};
    });
  });

  app.post<{ Params: { draftId: string } }>(
    "/api/v1/registry-entries/drafts/:draftId/publish",
    async (request, reply) => {
      const { session, actor, idempotencyKey } = requireMutationContext(request);
      // The approver states which revision of the draft they read.
      const expectedDraftVersion = requireIfMatch(request);

      const target = await authorizedProjectLookup(session, "registry.publish",
        () => draftPublicationTarget(sql, actor, request.params.draftId), (value) => value.projectId);
      const publisher = subjectOf(session);
      const ownDraft = target.proposer === publisher;
      const resource = projectResource(target.projectId, {
        sensitivity: "public",
        state: "pending",
        statesAllowingAction: ["pending"],
        separationSensitive: true,
      });
      const publisherRole = ownDraft ? "administrator" : "reviewer";
      const effectiveRole = assertAuthorized(session, "registry.publish", resource, sessionFacts(session), [publisherRole]);
      const body = parseBody(publishRegistryDraftRequest, request.body);

      const { requestId, asOf, correlationId } = request.context;
      const requestHash = hashRequest(request);

      return withActor(sql, actor, (tx) =>
        withIdempotency(tx, idempotencyKey, requestHash, async () => {
          const draft = await lockDraft(tx, request.params.draftId);
          if (!draft) throw notFound("Draft not found");
          // A blackout on the project blocks publication (11 §11.12), checked at the publish step.
          assertVersionMatches(expectedDraftVersion, draft.version, "registry_publication_draft");

          if (draft.state !== "pending") {
            throw unprocessable("REGISTRY_DRAFT_ALREADY_DECIDED", "Draft is already decided", {
              state: draft.state,
            });
          }

          const subject = await validatePublicationDraft(
            tx, draft, ownDraft, session.subjectId, body.personIdentifierPublicationApproved,
          );

          /**
           * `status` holds the lifecycle **after** publication.
           *
           * The draft may carry the pre-publication state the screen showed (`draft`), but
           * `registered` in 11 §11.4 means "a Registry record exists", and this very request
           * creates that record. The server decides; lifecycle is **not a value the client
           * gets to claim.**
           */
          const reviewBundle = await freezeReviewBundle(tx, subject.projectId, draft.registry_type, draft.subject_id, draft.projection);
          const publishedProjection = {
            ...draft.projection, status: subject.publishedStatus, reviewCommitment: reviewBundle.commitment,
          };
          const projectionCheck = publicProjection.safeParse(publishedProjection);
          if (!projectionCheck.success) {
            throw unprocessable(
              "PUBLICATION_PROJECTION_INVALID",
              "Projection does not match the public schema",
              { issues: projectionCheck.error.issues },
            );
          }
          const contentHash = hashProjection(publishedProjection as never);

          const [existingEntry] = await tx<{ id: string; subject_id: string }[]>`
            SELECT id, subject_id FROM core.registry_entries
            WHERE registry_type = ${draft.registry_type} AND public_key = ${draft.public_key}
          `;
          if (existingEntry && existingEntry.subject_id !== draft.subject_id) {
            throw conflict("REGISTRY_KEY_TAKEN", REGISTRY_KEY_TAKEN_MESSAGE);
          }

          const entryId = existingEntry?.id ?? randomUUID();
          if (!existingEntry) {
            /**
             * `UNIQUE (registry_type, public_key)` spans the Registry on purpose: the public URL
             * is `/registries/{type}/{publicKey}`, so one key must name one entry. An entry
             * outside the caller's reach is invisible under RLS, so the lookup above misses it
             * and the constraint is what refuses it — answered as the same conflict, in the same
             * words, so the response does not reveal who holds the key.
             */
            await tx`
              INSERT INTO core.registry_entries (
                id, registry_type, subject_id, public_key
              ) VALUES (
                ${entryId}, ${draft.registry_type}, ${draft.subject_id},
                ${draft.public_key}
              )
            `.catch((caught: unknown) => {
              if (isRegistryKeyViolation(caught)) {
                throw conflict("REGISTRY_KEY_TAKEN", REGISTRY_KEY_TAKEN_MESSAGE);
              }
              throw caught;
            });
          }

          const [previous] = await tx<{ id: string; version: number }[]>`
            SELECT id, version FROM core.registry_entry_versions
            WHERE entry_id = ${entryId} ORDER BY version DESC LIMIT 1
          `;

          const versionId = randomUUID();
          const nextVersion = (previous?.version ?? 0) + 1;

          await tx`
            INSERT INTO core.registry_entry_versions (
              id, entry_id, version, status, public_projection,
              content_hash, source_snapshot_hash, policy_version, schema_version,
              previous_version_id, published_at, serialization_version
            ) VALUES (
              ${versionId}, ${entryId}, ${nextVersion}, 'published',
              ${tx.json(publishedProjection as never)}, ${contentHash},
              ${draft.source_snapshot_hash}, ${draft.policy_version}, ${draft.schema_version},
              ${previous?.id ?? null}, now(), '2'
            )
          `;

          await tx`INSERT INTO core.registry_review_bundles(entry_version_id,project_id,bundle,bundle_hash)
            VALUES(${versionId},${subject.projectId},${tx.json(reviewBundle.bundle as never)},${reviewBundle.bundleHash})`;

          // The previous version is not deleted; it is linked as superseded (invariant 4).
          if (previous) {
            await tx`
              UPDATE core.registry_entry_versions
              SET status = 'superseded', superseded_by_id = ${versionId}
              WHERE id = ${previous.id}
            `;
          }

          await recordPublishedDraft(tx, {
            draftId: draft.id,
            publisher,
            versionId,
            personIdentifierPublicationApproved: body.personIdentifierPublicationApproved,
            administratorSessionId: ownDraft ? session.sessionId : null,
          });

          /**
           * 04 §4.3 — `draft→registered`.
           *
           * The transition table's guard is "Project Registry minimum fields and accountable
           * subject", and this publication is what satisfies it.
           *
           * **Moves only from `draft`.** The `WHERE` is that guard — publishing from another
           * state leaves the state as is. Reverting suspended via publication would reinstate
           * without incident closure, and who decides that is not yet determined.
           *
           * Verification registries do not mean the project is registered, so they are not
           * touched.
           */
          if (draft.registry_type === "project") {
            const moved = await tx<{ id: string; version: number }[]>`
              UPDATE core.projects
              SET lifecycle_state = 'registered', version = version + 1, updated_at = now()
              WHERE id = ${subject.projectId} AND lifecycle_state = 'draft'
              RETURNING id, version
            `;

            if (moved.length > 0) {
              /**
               * Also recorded in the transition history — migration `0031`.
               *
               * Why a separate table from the audit log: audit is "who did what" and history is
               * "where this project has been". Extracting the latter from the audit log would
               * require parsing command strings, which turns the strings into a schema.
               */
              await tx`
                INSERT INTO core.project_lifecycle_transitions (
                  project_id, from_state, to_state, reason, actor_subject_id
                ) VALUES (
                  ${subject.projectId}, 'draft', 'registered',
                  'Project Registry publication satisfied the 04 §4.3 guard',
                  ${session.subjectId}
                )
              `;

              await recordAudit(tx, {
                effectiveRole,
                session,
                command: "project.lifecycle.transitioned",
                resourceType: "project",
                resourceId: subject.projectId,
                afterVersion: moved[0]!.version,
                correlationId,
                requestIp: request.clientIp,
                detail: { from: "draft", to: "registered", cause: "registry.version.published" },
              });
            }
          }

          await recordAudit(tx, {
            effectiveRole,
            session,
            command: "registry.version.published",
            resourceType: "registry_entry_version",
            resourceId: versionId,
            afterVersion: nextVersion,
            correlationId,
            requestIp: request.clientIp,
            detail: {
              registryType: draft.registry_type,
              publicKey: draft.public_key,
              draftId: draft.id,
              draftedBySubjectId: draft.proposed_by_subject_id,
              selfPublished: ownDraft,
              personIdentifierPublicationApproved: body.personIdentifierPublicationApproved,
            },
          });

          await enqueueEvent(tx, {
            eventType: "registry.version.published",
            aggregateId: versionId,
            aggregateVersion: nextVersion,
            payload: { registryType: draft.registry_type, contentHash, selfPublished: ownDraft },
            correlationId,
          });

          reply.header("etag", etagOf(draft.version + 1));
          return {
            id: versionId,
            entryId,
            draftId: draft.id,
            registryType: draft.registry_type,
            publicKey: draft.public_key,
            version: nextVersion,
            status: "published",
            contentHash,
            policyVersion: draft.policy_version,
            schemaVersion: draft.schema_version,
            serializationVersion: "2" as const,
            publishedAt: new Date().toISOString(),
            requestId,
            asOf,
          };
        }),
      );
    },
  );

  app.post<{ Params: { entryId: string } }>(
    "/api/v1/registry-entries/:entryId/revoke",
    async (request) => {
      const { session, actor, idempotencyKey } = requireMutationContext(request);
      // States which version is revoked. Otherwise, if a new version was published after the
      // lookup, the wrong one would be revoked.
      const expectedVersion = requireIfMatch(request);

      const parsed = z.object({ reasonCode: z.string().min(1) }).safeParse(request.body);
      if (!parsed.success) throw badRequest("REQUEST_INVALID", "reasonCode is required");

      const projectId = await authorizedProjectLookup(session, "registry.revoke", () => withActor(sql, actor, async tx => {
        const [entry] = await tx<{registry_type:"project"|"verification";subject_id:string}[]>`
          SELECT registry_type,subject_id FROM core.registry_entries WHERE id=${request.params.entryId}`;
        if (!entry) throw notFound("Registry entry not found");
        return registrySubjectProjectId(tx, entry.registry_type, entry.subject_id);
      }), id => id);
      const effectiveRole = assertAuthorized(
        session,
        "registry.revoke",
        projectResource(projectId, {
          sensitivity: "public",
          state: "published",
          statesAllowingAction: ["published"],
        }),
        sessionFacts(session),
      );

      const { requestId, asOf, correlationId } = request.context;
      const requestHash = hashRequest(request);

      return withActor(sql, actor, (tx) =>
        withIdempotency(tx, idempotencyKey, requestHash, async () => {
          const [version] = await tx<{ id: string; status: string; version: number }[]>`
            SELECT id, status, version FROM core.registry_entry_versions
            WHERE entry_id = ${request.params.entryId} AND status = 'published'
            ORDER BY version DESC
            FOR UPDATE
            LIMIT 1
          `;

          if (!version) throw notFound("Published version not found");
          assertVersionMatches(expectedVersion, version.version, "registry_entry_version");

          // A state transition, not a deletion. projection and content_hash remain as is.
          await tx`
            UPDATE core.registry_entry_versions
            SET status = 'revoked', revoked_at = now()
            WHERE id = ${version.id}
          `;

          await recordAudit(tx, {
            effectiveRole,
            session,
            command: "registry.version.revoked",
            resourceType: "registry_entry_version",
            resourceId: version.id,
            reason: parsed.data.reasonCode,
            correlationId,
            requestIp: request.clientIp,
          });

          await enqueueEvent(tx, {
            eventType: "registry.version.revoked",
            aggregateId: version.id,
            aggregateVersion: version.version,
            payload: { reasonCode: parsed.data.reasonCode },
            correlationId,
          });

          return {
            id: version.id,
            status: "revoked",
            revokedAt: new Date().toISOString(),
            requestId,
            asOf,
          };
        }),
      );
    },
  );

  // --- anchor ------------------------------------------------------------

  app.post("/api/v1/anchor-batches", async (request) => {
    const { session, actor, idempotencyKey } = requireMutationContext(request);

    const body = parseBody(createProjectAnchorBatchRequest, request.body);
    const projectId = body.projectId.toLowerCase();
    const action = "anchor.batch.create";
    await authorizedProjectLookup(session, action, () => withActor(sql, actor, async tx => {
      const [project] = await tx`SELECT id FROM core.projects WHERE id = ${projectId}`;
      if (!project) throw notFound("Project not found");
      return projectId;
    }), id => id);
    const effectiveRole = assertAuthorized(
      session,
      action,
      projectResource(projectId, {
        sensitivity: "public",
        state: "ready",
        statesAllowingAction: ["ready"],
      }),
      sessionFacts(session),
    );

    if (!config.anchorSubmissionsEnabled) {
      throw unavailable("ANCHOR_SUBMISSIONS_UNAVAILABLE", "Batch submission is currently unavailable.");
    }
    const { requestId, asOf, correlationId } = request.context;
    const requestHash = hashRequest(request);

    return withActor(sql, actor, (tx) =>
      withIdempotency(tx, idempotencyKey, requestHash, async () => {
        // Serialize creation for this project. The unique leaf index also guards other writers.
        await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`anchor-batch:${projectId}`}::TEXT, 0))`;
        const batch = await buildAnchorBatch(tx, projectId);
        const batchRowId = randomUUID();

        await tx`
          INSERT INTO chain.anchor_batches (
            id, project_id, batch_id, merkle_root, manifest_hash,
            manifest_object_key, schema_version, record_count
          ) VALUES (
            ${batchRowId}, ${projectId}, ${batch.batchId}, ${batch.root},
            ${batch.manifestHash}, ${`manifests/${batch.batchId}.json`}, '1',
            ${batch.recordCount}
          )
        `;

        for (const [index, leaf] of batch.leaves.entries()) {
          await tx`
            INSERT INTO chain.anchor_batch_leaves (batch_id, leaf_hash, entry_version_id, leaf_index, leaf_payload)
            VALUES (${batchRowId}, ${leaf.leafHash}, ${leaf.entryVersionId}, ${index}, ${tx.json(leaf.leaf as never)})
          `;
        }

        // The transaction is still created. The chain worker submits and confirms it.
        await tx`
          INSERT INTO chain.transactions (
            id, batch_id, intent_key, chain_id, state
          ) VALUES (
            ${randomUUID()}, ${batchRowId},
            ${`anchor:${batch.batchId}`}, ${config.anchorChainId}, 'created'
          )
        `;

        await recordAudit(tx, {
          effectiveRole,
          session,
          projectId,
          command: "anchor.batch.created",
          resourceType: "anchor_batch",
          resourceId: batchRowId,
          correlationId,
          requestIp: request.clientIp,
          detail: { recordCount: batch.recordCount, root: batch.root },
        });

        await enqueueEvent(tx, {
          eventType: "anchor.submitted",
          aggregateId: batchRowId,
          aggregateVersion: 1,
          payload: { batchId: batch.batchId, root: batch.root },
          correlationId,
        });

        return {
          id: batchRowId,
          batchId: batch.batchId,
          root: batch.root,
          manifestHash: batch.manifestHash,
          recordCount: batch.recordCount,
          // Not on chain yet. Kept distinct from included/confirmed.
          confirmationState: "created",
          requestId,
          asOf,
        };
      }),
    );
  });

  /**
   * Anchor batch status lookup — 08 §8.9.
   *
   * Without a way to see what happened after a batch was created, an operator cannot tell
   * whether submission is stuck or awaiting confirmation. The state is not flattened into
   * "in progress/done"; the chain state is returned as is.
   */
  app.get("/api/v1/anchor-batches", async (request) => {
    const { session, actor } = requireReadContext(request);
    const { requestId, asOf } = request.context;

    /**
     * Reads also check roles — 02 §2.1.
     *
     * Previously it was "RLS scopes the rows, so that is enough". That made any live account
     * equal read permission, letting accounts without roles see batch state and
     * transaction hashes. Published roots are public, but **submission history and failure state
     * are operational information**.
     *
     * Public lookup is handled by `/api/v1/public/*` below, which is unauthenticated.
     */
    assertAuthorized(
      session,
      "anchor.read",
      registryResource({ sensitivity: "public" }),
      sessionFacts(session),
    );

    const rows = await withActor(sql, actor, (tx) =>
      tx<
        {
          id: string;
          batch_id: string;
          merkle_root: string;
          manifest_hash: string;
          record_count: number;
          created_at: Date;
          chain_id: number | null;
          state: string | null;
          tx_hash: string | null;
          block_number: string | null;
          confirmations: number | null;
          attempts: number | null;
          last_error: string | null;
          submitted_at: Date | null;
          confirmed_at: Date | null;
          reorg_count: string;
          proposal_safe_address: string | null;
          proposal_calldata_hash: string | null;
          proposal_state: string | null;
          proposal_created_at: Date | null;
          move_to_chain_id: number | null;
          move_requested_at: Date | null;
          move_checked_at: Date | null;
          move_wait_reason: string | null;
          last_move_command: string | null;
          last_move_at: Date | null;
          last_move_reason: string | null;
          last_move_detail: { toChainId?: unknown; result?: unknown } | null;
        }[]
      >`
        SELECT b.id, b.batch_id, b.merkle_root, b.manifest_hash, b.record_count,
               b.created_at, t.chain_id, t.state, t.tx_hash, t.block_number,
               t.confirmations, t.attempts, t.last_error, t.submitted_at,
               t.confirmed_at,
               (SELECT count(*) FROM chain.reorg_events r WHERE r.transaction_id = t.id)
                 AS reorg_count,
               p.safe_address AS proposal_safe_address,
               p.calldata_hash AS proposal_calldata_hash,
               p.state AS proposal_state,
               p.created_at AS proposal_created_at,
               t.move_to_chain_id, t.move_requested_at, t.move_checked_at, t.move_wait_reason,
               last_move.command AS last_move_command, last_move.occurred_at AS last_move_at,
               last_move.reason AS last_move_reason, last_move.detail AS last_move_detail
        FROM chain.anchor_batches b
        LEFT JOIN chain.transactions t ON t.batch_id = b.id
        LEFT JOIN chain.anchor_proposals p
          ON p.transaction_id = t.id AND p.state = 'proposed'
        -- The batch's latest resubmit or move outcome; shown only when the worker refused the
        -- move, so a refusal stays visible until a person resubmits again (audit_events_resource_idx).
        LEFT JOIN LATERAL (
          SELECT e.command, e.occurred_at, e.reason, e.detail
          FROM audit.events e
          WHERE e.resource_type = 'anchor_batch' AND e.resource_id = b.id
            AND e.command IN (
              'anchor.batch.resubmit_requested',
              'anchor.batch.chain_moved',
              'anchor.batch.chain_move_refused'
            )
          ORDER BY e.occurred_at DESC, e.id DESC
          LIMIT 1
        ) last_move ON true
        ORDER BY b.created_at DESC, b.id DESC
        LIMIT ${ANCHOR_BATCH_LIST_LIMIT + 1}
      `,
    );
    const window = capRows(rows, ANCHOR_BATCH_LIST_LIMIT);

    return {
      truncated: window.truncated,
      limit: window.limit,
      items: window.items.map((row) => ({
        id: row.id,
        batchId: row.batch_id,
        root: row.merkle_root,
        manifestHash: row.manifest_hash,
        recordCount: row.record_count,
        createdAt: row.created_at.toISOString(),
        chainId: row.chain_id ?? config.anchorChainId,
        // No transaction row means it has not been created yet. It must not look like success.
        confirmationState: row.state ?? "created",
        transactionHash: row.tx_hash,
        blockNumber: row.block_number,
        confirmations: row.confirmations ?? 0,
        attempts: row.attempts ?? 0,
        lastError: row.last_error,
        submittedAt: row.submitted_at?.toISOString() ?? null,
        confirmedAt: row.confirmed_at?.toISOString() ?? null,
        reorgCount: Number(row.reorg_count),
        // Flags states that do not resolve on their own. A person must intervene.
        needsAttention: ["failed", "reverted", "dropped", "reconciliation_required"].includes(
          row.state ?? "",
        ),
        proposal: row.proposal_safe_address
          ? {
              safeAddress: row.proposal_safe_address,
              calldataHash: row.proposal_calldata_hash!,
              state: row.proposal_state!,
              createdAt: row.proposal_created_at!.toISOString(),
            }
          : null,
        moveRequest: moveRequestOf(row),
        moveRefusal: moveRefusalOf(row),
      })),
      requestId,
      asOf,
    };
  });

  /**
   * Resubmission of a stuck anchor batch — 08 §8.9.
   *
   * `dropped`, `reconciliation_required`, and `failed` do not resolve on their own.
   * If the worker resubmitted on its own it could post the same root twice, and even if the
   * contract rejects with `BatchAlreadyExists`, gas is spent.
   *
   * **The root is not rebuilt.** The same batch is posted again with the same root —
   * resubmission does not create a new fact; it retries putting an already settled fact
   * on chain.
   */
  app.post<{ Params: { batchId: string } }>(
    "/api/v1/anchor-batches/:batchId/resubmit",
    async (request) => {
      const { session, actor, idempotencyKey } = requireMutationContext(request);

      const effectiveRole = assertAuthorized(
        session,
        "anchor.submit",
        registryResource({
          sensitivity: "public",
          state: "ready",
          statesAllowingAction: ["ready"],
        }),
        sessionFacts(session),
      );

      if (!config.anchorSubmissionsEnabled) {
        throw unavailable("ANCHOR_SUBMISSIONS_UNAVAILABLE", "Batch submission is currently unavailable.");
      }
      const { requestId, asOf, correlationId } = request.context;
      const requestHash = hashRequest(request);

      return withActor(sql, actor, (tx) =>
        withIdempotency(tx, idempotencyKey, requestHash, async () => {
          const [transaction] = await tx<
            StuckTransaction[]
          >`
            SELECT t.id, t.state, t.attempts, t.batch_id, t.chain_id, t.move_to_chain_id,
                   t.move_requested_at, t.move_checked_at, t.move_wait_reason
            FROM chain.transactions t
            WHERE t.batch_id = ${request.params.batchId}
            ORDER BY t.created_at DESC
            FOR UPDATE
            LIMIT 1
          `;

          if (!transaction) throw notFound("Transaction for this batch not found");

          // Does not roll back in-flight work. Resetting submitted/included to created would forget
          // a transaction already on chain and post the same root again.
          const RESUBMITTABLE = ["dropped", "reconciliation_required", "failed", "reverted"];
          if (!RESUBMITTABLE.includes(transaction.state)) {
            throw conflict("ANCHOR_NOT_RESUBMITTABLE", "This state is not eligible for resubmission", {
              currentState: transaction.state,
              resubmittableStates: RESUBMITTABLE,
            });
          }

          // Workers claim only their own CHAIN_ID's rows, so a reset left on another chain would
          // be reported as resubmitted while no worker ever sends it. Nor can this deployment
          // move the row: once moved, only the new chain's worker looks at it, so the root must
          // provably not be on the old chain, and only the old contract can say so — any holder
          // of its submitter role (the Safe, another signer) could have stored the batch there
          // without a trace in this database. So it records a request (0105) that the old
          // chain's worker carries out once nothing of the row is in flight there: it resets the
          // row onto the requested chain if the old contract lacks the batch, or drops the
          // request and reconciles the batch it found.
          const fromChainId = transaction.chain_id;
          if (fromChainId !== config.anchorChainId) {
            if (config.anchorChainId !== config.chainId) {
              throw conflict("ANCHOR_CHAIN_MOVE_BLOCKED", "CRE batch submission does not move historical batches between chains");
            }
            // A testnet deployment must not move a mainnet batch, nor the reverse: the record
            // would claim an anchor on a network of another standing. The old chain's worker checks
            // the same rule again before it moves anything (`processChainMoves`).
            if (!sameChainEnvironment(fromChainId, config.anchorChainId)) {
              throw conflict(
                "ANCHOR_CHAIN_MOVE_BLOCKED",
                "This batch was recorded on a network of another environment (mainnet/testnet)",
                {
                  reason: "cross_environment",
                  transactionChainId: fromChainId,
                  currentChainId: config.anchorChainId,
                },
              );
            }

            // Another transaction for the same batch has (or may get) an anchor of its own; the
            // move could only collide with it.
            const [other] = await tx<{ exists: boolean }[]>`
              SELECT EXISTS (
                SELECT 1 FROM chain.transactions
                WHERE id <> ${transaction.id} AND batch_id = ${transaction.batch_id}
              ) AS exists
            `;
            if (other!.exists) {
              throw conflict(
                "ANCHOR_CHAIN_MOVE_BLOCKED",
                "This batch has another transaction; resolve it on its own chain",
                {
                  reason: "other_transaction",
                  transactionChainId: fromChainId,
                  currentChainId: config.anchorChainId,
                },
              );
            }

            const moveResponse = (requested: Parameters<typeof moveRequestOf>[0]) => ({
              id: request.params.batchId,
              confirmationState: transaction.state,
              previousState: transaction.state,
              attempts: transaction.attempts,
              moveRequest: moveRequestOf(requested),
              requestId,
              asOf,
            });

            // Asking again for the same chain changes nothing: the request stands, with what the
            // old chain's worker last saw of it. Touching the row (`updated_at`) would void the
            // check that worker may be part way through — it moves a row only if the row is
            // exactly as it checked it — and a repeated click is not a new decision to audit.
            if (transaction.move_to_chain_id === config.anchorChainId) {
              return moveResponse(transaction);
            }

            // Asking for a different chain replaces the request, starts its wait afresh, and the
            // audit records the target it replaced.
            const [requested] = await tx<
              { move_requested_at: Date; move_checked_at: Date | null; move_wait_reason: string | null }[]
            >`
              UPDATE chain.transactions
              SET move_to_chain_id = ${config.anchorChainId}, move_requested_at = now(),
                  move_checked_at = NULL, move_wait_reason = NULL, updated_at = now()
              WHERE id = ${transaction.id}
              RETURNING move_requested_at, move_checked_at, move_wait_reason
            `;

            await recordAudit(tx, {
              effectiveRole,
              session,
              command: "anchor.batch.resubmit_requested",
              resourceType: "anchor_batch",
              resourceId: request.params.batchId,
              reason: "chain_move_requested",
              correlationId,
              requestIp: request.clientIp,
              detail: {
                fromChainId,
                toChainId: config.anchorChainId,
                state: transaction.state,
                ...(transaction.move_to_chain_id === null
                  ? {}
                  : { replacedToChainId: transaction.move_to_chain_id }),
              },
            });

            return moveResponse({ move_to_chain_id: config.anchorChainId, ...requested! });
          }

          // Resets the attempt count to 0. A person checked the cause and decided, so the
          // previous attempts' cap is not inherited. The contract goes with the hash it was
          // recorded for. A CRE retry keeps that Receiver until the worker verifies any cutover.
          // Its failed-search timing also starts
          // fresh, including historical terminal rows that retained an old schedule. A pending
          // request to move to another chain is withdrawn: the row is resubmitted where it is.
          // The old chain's worker carries out a move with this same reset, onto the requested
          // chain.
          await tx`
            UPDATE chain.transactions
            SET state = 'created', attempts = 0,
                tx_hash = NULL,
                contract_address = CASE WHEN ${config.anchorChainId !== config.chainId} THEN contract_address ELSE NULL END,
                block_number = NULL, block_hash = NULL,
                confirmations = 0, confirmed_at = NULL, submitted_at = NULL,
                chain_search_failed_since = NULL, retry_after = NULL,
                cre_lookup_hash = NULL, cre_lookup_until = NULL, cre_next_attempt_at = NULL,
                cre_retry_requested = ${config.anchorChainId !== config.chainId} AND contract_address IS NOT NULL,
                move_to_chain_id = NULL, move_requested_at = NULL,
                move_checked_at = NULL, move_wait_reason = NULL,
                last_error = ${`resubmitted_from_${transaction.state}`},
                updated_at = now()
            WHERE id = ${transaction.id}
          `;

          await recordAudit(tx, {
            effectiveRole,
            session,
            command: "anchor.batch.resubmit_requested",
            resourceType: "anchor_batch",
            resourceId: request.params.batchId,
            reason: `from_${transaction.state}`,
            correlationId,
            requestIp: request.clientIp,
            detail: {
              previousAttempts: transaction.attempts,
              ...(transaction.move_to_chain_id === null
                ? {}
                : { withdrawnMoveToChainId: transaction.move_to_chain_id }),
            },
          });

          return {
            id: request.params.batchId,
            confirmationState: "created",
            previousState: transaction.state,
            attempts: 0,
            moveRequest: null,
            requestId,
            asOf,
          };
        }),
      );
    },
  );
}

interface StuckTransaction {
  readonly id: string;
  readonly state: string;
  readonly attempts: number;
  readonly batch_id: string;
  readonly chain_id: number;
  readonly move_to_chain_id: number | null;
  readonly move_requested_at: Date | null;
  readonly move_checked_at: Date | null;
  readonly move_wait_reason: string | null;
}

function moveRequestOf(row: {
  move_to_chain_id: number | null;
  move_requested_at: Date | null;
  move_checked_at: Date | null;
  move_wait_reason: string | null;
}): {
  toChainId: number;
  requestedAt: string;
  lastCheckedAt: string | null;
  waitReason: string | null;
} | null {
  return row.move_to_chain_id === null || row.move_requested_at === null
    ? null
    : {
        toChainId: row.move_to_chain_id,
        requestedAt: row.move_requested_at.toISOString(),
        lastCheckedAt: row.move_checked_at?.toISOString() ?? null,
        waitReason: row.move_wait_reason,
      };
}

/** The old chain's worker refused the batch's last requested move (its audit event). */
function moveRefusalOf(row: {
  last_move_command: string | null;
  last_move_at: Date | null;
  last_move_reason: string | null;
  last_move_detail: { toChainId?: unknown; result?: unknown } | null;
}): { toChainId: number | null; reason: string; result: string | null; refusedAt: string } | null {
  if (row.last_move_command !== "anchor.batch.chain_move_refused") return null;
  if (row.last_move_at === null || row.last_move_reason === null) return null;
  const detail = row.last_move_detail ?? {};
  return {
    toChainId: typeof detail.toChainId === "number" ? detail.toChainId : null,
    reason: row.last_move_reason,
    result: typeof detail.result === "string" ? detail.result : null,
    refusedAt: row.last_move_at.toISOString(),
  };
}

function assertDraftStillPublishable(
  draft: DraftRow,
  subject: PublicationSubject,
  personIdentifierPublicationApproved: boolean,
): void {
  const staleFields = [
    ...(subject.sourceSnapshotHash === draft.source_snapshot_hash ? [] : ["sourceSnapshotHash"]),
    ...(subject.commercialReuse === draft.commercial_reuse ? [] : ["commercialReuse"]),
    ...projectionMismatches(draft.projection, subject),
  ];
  if (staleFields.length > 0) {
    throw conflict(
      "REGISTRY_DRAFT_STALE",
      "The record changed since this draft was made. Reject it and draft again",
      { staleFields },
    );
  }

  const publishCheck = checkPublishable({
    fields: Object.keys(draft.projection),
    sensitivity: "public",
    // The caller either holds independent reviewer authority or passed the restricted project projection check.
    disclosureApproved: true,
    containsPersonLevelIdentifier: draft.contains_person_level_identifier,
    personIdentifierSafeguards: safeguardsOf(
      {
        lawfulBasis: draft.lawful_basis,
        purpose: draft.purpose,
        retention: draft.retention,
        acknowledgedAt: draft.irreversibility_acknowledged_at,
      },
      personIdentifierPublicationApproved,
    ),
    commercialReuse: subject.commercialReuse,
    publishedAsCommercialBasis: draft.published_as_commercial_basis,
  });
  if (!publishCheck.allowed) {
    throw unprocessable(publishCheck.reason, "This projection cannot be published", {
      offendingFields: publishCheck.offendingFields,
    });
  }
}
