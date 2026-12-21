import type { FastifyInstance } from "fastify";
import type postgres from "postgres";
import type { MetricsRegistry } from "../metrics.js";

/**
 * Operational endpoints — 06 §6.9.
 *
 * `/health/*` and `/metrics` are not part of the API contract (`ROUTES`). Orchestrators and
 * collectors call them; they are not a versioned public API.
 *
 * **Metrics are not authenticated.** Instead they carry no identifying data such as organization or
 * path parameters — leaving it out is more reliable than gating it. Restricting exposure to the
 * internal network is the deployment's job.
 */
export async function registerHealthRoutes(
  app: FastifyInstance,
  sql: postgres.Sql,
  metrics: MetricsRegistry | undefined,
  // No default: an ops endpoint left open because a caller forgot the guard is not a safe default.
  allowPeer: (peer: string | undefined) => boolean,
  anchorChainId: number,
  anchorWorkerExpected?: boolean,
): Promise<void> {
  /**
   * Peers outside `OPS_ENDPOINT_CIDRS` get the same answer as an unknown path.
   *
   * Nothing here needs auth on the container network, but once the API host is reachable
   * from the internet, readiness and the operational gauges must not be. A 403 would confirm
   * the path exists; the not-found envelope says nothing.
   */
  app.addHook("onRequest", async (request, reply) => {
    const url = request.routeOptions.url;
    if (url !== "/health/live" && url !== "/health/ready" && url !== "/metrics") return;
    // A request that came through a proxy carries a forwarding header; its socket peer is the
    // proxy, often on a private range. The collector scrapes the API directly and sends none.
    const proxied =
      request.headers["x-forwarded-for"] !== undefined ||
      request.headers["forwarded"] !== undefined ||
      request.headers["x-real-ip"] !== undefined;
    if (!proxied && allowPeer(request.socket.remoteAddress)) return;
    return reply.status(404).send({
      code: "NOT_FOUND",
      message: "The requested route does not exist",
      retryable: false,
      correlationId: request.context?.correlationId ?? "unknown",
    });
  });

  app.get("/health/live", async () => ({ status: "live" }));

  if (metrics) {
    app.get("/metrics", async (_request, reply) => {
      /**
       * Refreshes DB gauges on every scrape.
       *
       * In-process counters do not catch a **stalled worker**. A dead worker reports nothing
       * and alert rules go quiet. Counting the backlog here makes the stall itself visible as
       * a value.
       *
       * A failed aggregate query does not fail the whole scrape. On failure
       * `mpc_gauge_scrape_failed_total` increments, and that itself is alertable — returning
       * 502 would leave a trace only in collector logs, none in the metrics.
       */
      try {
        const rows = await sql<{ metric: string; label: string; value: string }[]>`
          SELECT * FROM core.operational_gauges()
        `;
        // The generic anchor gauge timestamps the last writer on any chain.
        // Select age and binding together for the configured submission target.
        const workerStatus = await sql<{ label: string; status: string | null; age: string }[]>`
          WITH samples AS (
            SELECT worker_kind,
              CASE WHEN worker_kind = 'anchor'
                THEN detail->'chains'->${String(anchorChainId)}::text
                ELSE coalesce(detail, '{}'::jsonb)
              END AS sample
            FROM core.worker_heartbeats WHERE worker_kind IN ('scan', 'anchor')
          )
          SELECT worker_kind AS label, sample->>'status' AS status,
            greatest(0, floor(extract(epoch FROM now()) -
              CASE WHEN worker_kind = 'anchor' THEN (sample->>'seen')::numeric END)) AS age
          FROM samples WHERE worker_kind = 'scan' OR jsonb_typeof(sample->'seen') = 'number'
        `;
        metrics.setGauges([
          { metric: "gauge_refresh_success", label: "all", value: 1 },
          // Keep the last observed heartbeat intact across retirement and restart.
          ...(anchorWorkerExpected === undefined ? [] : [
            { metric: "worker_expected", label: "anchor", value: Number(anchorWorkerExpected) },
          ]),
          ...rows.filter(row => row.metric !== "worker_seconds_since_heartbeat" || row.label !== "anchor")
            .map(row => ({ metric: row.metric, label: row.label, value: Number(row.value) })),
          ...workerStatus.flatMap(({ label, status, age }) => label === "anchor" ? [
            { metric: "worker_seconds_since_heartbeat", label, value: Number(age) },
            { metric: "worker_binding_unavailable", label, value: Number(status === "binding_unavailable") },
          ] : [
            { metric: "worker_unauthorized", label, value: Number(status === "unauthorized") },
          ]),
        ]);
      } catch {
        // Never present a previous heartbeat age or binding as a fresh sample.
        metrics.setGauges([{ metric: "gauge_refresh_success", label: "all", value: 0 }]);
        metrics.incrementCounter("mpc_gauge_scrape_failed_total");
      }

      reply.header("content-type", "text/plain; version=0.0.4; charset=utf-8");
      return metrics.render();
    });
  }

  app.get("/health/ready", async (request, reply) => {
    try {
      await sql`SELECT 1`;
      return { status: "ready" };
    } catch {
      // A failure is not reported as success (06 §6.8: no hidden success).
      return reply.status(503).send({
        code: "DATABASE_UNAVAILABLE",
        message: "Cannot connect to the database",
        retryable: true,
        correlationId: request.context.correlationId,
      });
    }
  });
}
