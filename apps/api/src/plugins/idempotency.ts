import type { ActorContext } from "@mpc/db";
import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyRequest } from "fastify";
import type postgres from "postgres";
import { withActor } from "@mpc/db";
import { conflict } from "../errors.js";

/**
 * Mutation idempotency — 07 §7.1.
 *
 * The same request with the same key returns the stored response as is. A **different**
 * request with the same key is rejected. A client reusing a key while changing the payload is
 * a bug, and silently executing it causes duplicate side effects.
 *
 * **What "the same request" covers.** Keys are stored Registry-wide, so the hash carries the rest:
 * the method, the path with its parameters filled in, and the acting subject, besides the
 * payload. Hashing the body alone let the same key and body sent to another resource, or by
 * another person, replay a response that was never theirs. The query string is
 * left out — mutations do not read it.
 *
 * `payload` defaults to the body. Routes whose body is a stream pass what identifies it.
 */
export function hashRequest(request: FastifyRequest, payload: unknown = request.body): string {
  return mutationHash(request.method, request.url.split("?")[0]!, request.session?.subjectId ?? null, payload);
}

export function mutationHash(method: string, path: string, subjectId: string | null, payload: unknown): string {
  const scoped = { method, path, subjectId, payload: payload ?? null };
  return createHash("sha256").update(JSON.stringify(scoped)).digest("hex");
}

/**
 * Reservation for mutations that involve an external call.
 *
 * `withIdempotency` is for work finished within one transaction. Work that **sends requests
 * outside the DB**, like source lookup, cannot go inside it — it would hold the transaction and
 * locks while waiting for the external response.
 *
 * So it is split into three: reserve first, call out, then settle with the result.
 * Reserving first ensures **a retry does not call the source again**.
 * The registry's rate limit does not know our retry count.
 */
export async function reserveIdempotency<T>(
  tx: postgres.TransactionSql,
  key: string,
  requestHash: string,
): Promise<{ readonly replay: T } | { readonly replay: null }> {
  // Decide races with INSERT. Reading first and inserting when absent lets two concurrent
  // requests both pass.
  const inserted = await tx`
    INSERT INTO core.idempotency_keys (key, request_hash)
    VALUES (${key}, ${requestHash})
    ON CONFLICT (key) DO NOTHING
    RETURNING key
  `;

  if (inserted.length > 0) return { replay: null };

  const previous = await lookupIdempotency<T>(tx, key, requestHash);
  if (!previous) throw conflict("IDEMPOTENCY_IN_FLIGHT", "The same request is in progress");
  return previous;
}

// Legacy digests can match existing reservations only. Inserts always use the canonical digest.
type RequestDigest = string | { readonly canonical: string; readonly legacy: readonly string[] };

export function matchesRequestHash(stored: string, digest: RequestDigest): boolean {
  const previous = Buffer.from(stored);
  const candidates = typeof digest === "string" ? [digest] : [digest.canonical, ...digest.legacy];
  // Evaluate every supported spelling, including when the canonical digest matches.
  return candidates.map(candidate => {
    const bytes = Buffer.from(candidate);
    return bytes.length === previous.length && timingSafeEqual(previous, bytes);
  }).includes(true);
}

/** A miss is not a reservation. Recheck under the write lock after any external read. */
export async function lookupIdempotency<T>(
  tx: postgres.TransactionSql,
  key: string,
  requestHash: RequestDigest,
): Promise<{ readonly replay: T } | null> {
  const [previous] = await tx<{ request_hash: string; response_snapshot: T | null }[]>`
    SELECT request_hash, response_snapshot
    FROM core.idempotency_keys
    WHERE key = ${key}
  `;

  if (!previous) return null;

  if (!matchesRequestHash(previous.request_hash, requestHash)) {
    throw conflict("IDEMPOTENCY_KEY_REUSE", "A different request arrived with the same key");
  }
  if (previous.response_snapshot === null) {
    throw conflict("IDEMPOTENCY_IN_FLIGHT", "The same request is in progress");
  }

  return { replay: previous.response_snapshot };
}

/**
 * Releases the reservation.
 *
 * Called when the external call or a subsequent write fails. Without it the key stays
 * `IDEMPOTENCY_IN_FLIGHT` forever and the client has no way to retry.
 */
export async function releaseIdempotency(
  sql: postgres.Sql,
  actor: ActorContext,
  key: string,
): Promise<void> {
  // Runs on the failure path, outside the failed transaction, so it sets the actor itself —
  // without it RLS sees no rows and the key silently stays in flight.
  await withActor(sql, actor, async (tx) => {
    await tx`
      DELETE FROM core.idempotency_keys
      WHERE key = ${key} AND response_snapshot IS NULL
    `;
  });
}

/**
 * Releases the reservation on a failure path without hiding that failure.
 *
 * The release opens its own transaction and can itself fail. Throwing that error would replace
 * the one the client needs to see, so it is logged and the original error stands.
 */
export async function releaseIdempotencyAfterFailure(
  sql: postgres.Sql,
  actor: ActorContext,
  key: string,
  log: { error: (detail: Record<string, unknown>, message: string) => void },
): Promise<void> {
  try {
    await releaseIdempotency(sql, actor, key);
  } catch (releaseError) {
    log.error({ err: releaseError }, "idempotency release failed after an earlier error");
  }
}

/** Settles the reservation with a result. Later calls with the same key get this response. */
export async function completeIdempotency<T>(
  tx: postgres.TransactionSql,
  key: string,
  result: T,
): Promise<void> {
  await tx`
    UPDATE core.idempotency_keys
    SET response_snapshot = ${tx.json(result as never)}, response_status = 200
    WHERE key = ${key}
  `;
}

export async function withIdempotency<T>(
  tx: postgres.TransactionSql,
  key: string,
  requestHash: RequestDigest,
  work: () => Promise<T>,
): Promise<T> {
  const previous = await lookupIdempotency<T>(tx, key, requestHash);
  if (previous) return previous.replay;

  await tx`
    INSERT INTO core.idempotency_keys (key, request_hash)
    VALUES (${key}, ${typeof requestHash === "string" ? requestHash : requestHash.canonical})
  `;

  const result = await work();

  await tx`
    UPDATE core.idempotency_keys
    SET response_snapshot = ${tx.json(result as never)}, response_status = 200
    WHERE key = ${key}
  `;

  return result;
}
