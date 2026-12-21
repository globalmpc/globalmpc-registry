import Fastify from "fastify";
import type postgres from "postgres";
import { registerHealthRoutes } from "../src/routes/health.js";
import { recordHeartbeat } from "@mpc/db";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../src/server.js";
import { loadConfig } from "../src/config.js";
import { createMetricsRegistry } from "../src/metrics.js";
import { setupFixture, signIn, testEnv, type TestFixture } from "./helpers/db.js";

const describeDb = process.env["DATABASE_URL"] ? describe : describe.skip;

/**
 * Metrics — 06 §6.9.
 *
 * Half of what this file checks is **what is left out**. Metrics are usually scraped
 * without auth, so whatever they contain is exposed.
 */
describe("metrics registry", () => {
  /**
   * Gauges.
   *
   * In-process counters do not catch **a stalled worker**. A dead worker reports
   * nothing, and alert rules go quiet.
   */
  it("emits gauges per state", () => {
    const metrics = createMetricsRegistry();
    metrics.setGauges([
      { metric: "anchor_transactions", label: "confirmed", value: 12 },
      { metric: "anchor_transactions", label: "failed", value: 2 },
      { metric: "outbox_pending", label: "all", value: 7 },
    ]);

    const output = metrics.render();
    expect(output).toContain('mpc_anchor_transactions{state="failed"} 2');
    expect(output).toContain('mpc_outbox_pending{state="all"} 7');
    // Emitting TYPE twice for one name makes Prometheus drop the whole scrape.
    expect(output.match(/# TYPE mpc_anchor_transactions gauge/g)).toHaveLength(1);
  });

  it("a gauge is current state, not cumulative", () => {
    const metrics = createMetricsRegistry();
    metrics.setGauges([{ metric: "outbox_pending", label: "all", value: 7 }]);
    metrics.setGauges([{ metric: "outbox_pending", label: "all", value: 3 }]);

    expect(metrics.render()).toContain('mpc_outbox_pending{state="all"} 3');
    expect(metrics.render()).not.toContain('mpc_outbox_pending{state="all"} 7');
  });


  it("drops cached readiness on a failed refresh and recovers on the next scrape", async () => {
    const server = Fastify();
    let fail = false;
    const sql = async (query: TemplateStringsArray) => {
      if (query[0]?.includes("operational_gauges")) return [];
      if (fail) throw new Error("unavailable");
      return [{ label: "anchor", status: null, age: "5" }];
    };
    await registerHealthRoutes(server, sql as unknown as postgres.Sql, createMetricsRegistry(), () => true, 56, true);
    const scrape = async () => (await server.inject({ method: "GET", url: "/metrics" })).body;
    try {
      expect(await scrape()).toContain('mpc_worker_seconds_since_heartbeat{state="anchor"} 5');
      fail = true;
      const failed = await scrape();
      expect(failed).toContain("mpc_gauge_scrape_failed_total 1");
      expect(failed).not.toContain("mpc_worker_");
      expect(failed).toContain('mpc_gauge_refresh_success{state="all"} 0');
      fail = false;
      const recovered = await scrape();
      expect(recovered).toContain('mpc_gauge_refresh_success{state="all"} 1');
      expect(recovered).toContain('mpc_worker_binding_unavailable{state="anchor"} 0');
    } finally {
      await server.close();
    }
  });

  it("counts requests and response time", () => {
    const metrics = createMetricsRegistry();
    metrics.observeRequest("GET", "/api/v1/projects", 200, 12);
    metrics.observeRequest("GET", "/api/v1/projects", 200, 40);

    const output = metrics.render();
    expect(output).toContain('http_requests_total{method="GET",route="/api/v1/projects",status="2xx"} 2');
    expect(output).toContain("http_request_duration_ms_sum");
    expect(output).toContain("http_request_duration_ms_count");
  });

  it("groups status codes by class", () => {
    // There is no reason to split 200 and 201; it only adds series.
    const metrics = createMetricsRegistry();
    metrics.observeRequest("POST", "/api/v1/projects", 200, 5);
    metrics.observeRequest("POST", "/api/v1/projects", 201, 5);

    expect(metrics.render()).toContain('status="2xx"} 2');
  });

  it("buckets are cumulative", () => {
    const metrics = createMetricsRegistry();
    metrics.observeRequest("GET", "/x", 200, 7);

    const output = metrics.render();
    // 7ms is not in le=5; it counts from le=10 up.
    expect(output).toContain('le="5"} 0');
    expect(output).toContain('le="10"} 1');
  });

  it("escapes quotes in label values", () => {
    // Unescaped, one broken line makes the scraper drop the whole file.
    const metrics = createMetricsRegistry();
    metrics.incrementCounter("app_events_total", { name: 'we"ird' });
    expect(metrics.render()).toContain('name="we\\"ird"');
  });
});

describeDb("metrics endpoint", () => {
  let fx: TestFixture;
  let app: FastifyInstance;

  beforeAll(async () => {
    fx = await setupFixture();
    app = await buildServer(loadConfig(testEnv()), fx.appSql);
  });

  afterAll(async () => {
    await app.close();
    await fx.close();
  });

  it.each(["true", "false"])("isolates the configured chain with submissions enabled=%s", async enabled => {
    const target = await buildServer(loadConfig(testEnv({
      CHAIN_ID: "56", ANCHOR_SUBMISSION_CHAIN_ID: "56", ANCHOR_SUBMISSIONS_ENABLED: enabled,
    })), fx.appSql);
    const scrape = async () => (await target.inject({ method: "GET", url: "/metrics" })).body;
    try {
      const initial = await scrape();
      expect(initial).toContain('mpc_worker_expected{state="anchor"} 1');
      expect(initial).not.toContain('mpc_worker_seconds_since_heartbeat{state="anchor"}');
      expect(await recordHeartbeat(fx.sql, "anchor", { chainId: 97 })).toBe(true);
      expect(await scrape()).not.toContain('mpc_worker_seconds_since_heartbeat{state="anchor"}');
      expect(await recordHeartbeat(fx.sql, "anchor", { chainId: 56, status: "binding_unavailable" })).toBe(true);
      await fx.sql`UPDATE core.worker_heartbeats SET detail = jsonb_set(detail, '{chains,56,seen}', '1') WHERE worker_kind = 'anchor'`;
      expect(await recordHeartbeat(fx.sql, "anchor", { chainId: 97 })).toBe(true);
      const stale = await scrape();
      expect(stale).toContain('mpc_worker_binding_unavailable{state="anchor"} 1');
      expect(stale).toMatch(/mpc_worker_seconds_since_heartbeat\{state="anchor"\} \d{9,}/);
      expect(await recordHeartbeat(fx.sql, "anchor", { chainId: 56 })).toBe(true);
      expect(await scrape()).toContain('mpc_worker_binding_unavailable{state="anchor"} 0');
      // A rolling restart can leave an unscoped heartbeat from an older binary.
      await fx.sql`UPDATE core.worker_heartbeats SET detail = '{"handled":1}', last_seen_at = now() WHERE worker_kind = 'anchor'`;
      expect(await scrape()).not.toContain('mpc_worker_seconds_since_heartbeat{state="anchor"}');
      expect(await recordHeartbeat(fx.sql, "anchor", { chainId: 56 })).toBe(true);
      expect(await scrape()).toContain('mpc_worker_seconds_since_heartbeat{state="anchor"}');
    } finally {
      await target.close();
      await fx.sql`DELETE FROM core.worker_heartbeats WHERE worker_kind = 'anchor'`;
    }
  });

  it("keeps the anchor heartbeat visible across retirement and restart", async () => {
    const age = (output: string) => Number(
      /^mpc_worker_seconds_since_heartbeat\{state="anchor"\} (\d+)$/m.exec(output)?.[1],
    );
    const scrape = async (expected: string) => {
      const instance = await buildServer(loadConfig({
        ...testEnv(), ANCHOR_SUBMISSION_CHAIN_ID: "97", ANCHOR_SUBMISSIONS_ENABLED: "false", ANCHOR_WORKER_EXPECTED: expected,
      }), fx.appSql);
      try {
        return (await instance.inject({ method: "GET", url: "/metrics" })).body;
      } finally {
        await instance.close();
      }
    };
    expect(await recordHeartbeat(fx.sql, "anchor", { chainId: 97 })).toBe(true);
    await fx.sql`UPDATE core.worker_heartbeats SET detail = jsonb_set(detail, '{chains,97,seen}', '1') WHERE worker_kind = 'anchor'`;
    try {
      const standalone = (await app.inject({ method: "GET", url: "/metrics" })).body;
      expect(standalone).not.toContain("mpc_worker_expected");
      for (const expected of ["false", "true"]) {
        const output = await scrape(expected);
        expect(output).toContain(`mpc_worker_expected{state="anchor"} ${expected === "true" ? 1 : 0}`);
        expect(age(output)).toBeGreaterThanOrEqual(3600);
      }
      expect(await recordHeartbeat(fx.sql, "anchor", { chainId: 97, status: "binding_unavailable" })).toBe(true);
      expect(age(await scrape("true"))).toBeLessThan(300);
      expect(await scrape("true")).toContain('mpc_worker_binding_unavailable{state="anchor"} 1');
      expect(await recordHeartbeat(fx.sql, "anchor", { chainId: 97 })).toBe(true);
      expect(await scrape("true")).toContain('mpc_worker_binding_unavailable{state="anchor"} 0');
    } finally {
      await fx.sql`DELETE FROM core.worker_heartbeats WHERE worker_kind = 'anchor'`;
    }
  });

  it("is readable without authentication", async () => {
    // Instead of requiring auth, it omits sensitive data. The scraper needs no token.
    const response = await app.inject({ method: "GET", url: "/metrics" });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("text/plain");
  });

  it("path parameters do not add series", async () => {
    const token = await signIn(app, fx.operatorA);
    await app.inject({
      method: "GET",
      url: `/api/v1/projects/${fx.projectA}`,
      headers: { authorization: `Bearer ${token}` },
    });

    const output = (await app.inject({ method: "GET", url: "/metrics" })).body;
    // A UUID in a label creates a series per project and kills the scraper.
    expect(output).not.toContain(fx.projectA);
    expect(output).toContain('route="/api/v1/projects/:projectId"');
  });

  it("does not use organization or project as a label", async () => {
    const token = await signIn(app, fx.operatorA);
    const response = await app.inject({
      method: "GET",
      url: "/api/v1/projects",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.statusCode).toBe(200);

    const output = (await app.inject({ method: "GET", url: "/metrics" })).body;
    expect(output).toContain('http_requests_total{method="GET",route="/api/v1/projects",status="2xx"} 1');
    // Metrics are unauthenticated, so a company list would be exposed.
  });

  /**
   * `MpcSignInFailureRate` watches every first-factor method, not only wallet sign-in (WP5):
   * once accounts sign in with a code, a SIWE-only counter would stay flat through a guessing run.
   */
  it("counts sign-in failures per first-factor method", async () => {
    await app.inject({ method: "POST", url: "/api/v1/auth/email/verify", payload: {} });
    await app.inject({ method: "POST", url: "/api/v1/auth/siwe/verify", payload: {} });

    const output = (await app.inject({ method: "GET", url: "/metrics" })).body;
    expect(output).toMatch(/mpc_sign_in_failed_total\{method="email_code",status="400"\} [1-9]/);
    // The removed SIWE route is an unmatched path now (404): it is no sign-in method, and no
    // `siwe_legacy` series exists to alert on (WP7).
    expect(output).not.toContain('method="siwe_legacy"');
    expect(output).not.toContain("mpc_siwe_verify_failed_total");
  });

  it("counts identity-provider callback failures by provider, never by a raw path segment", async () => {
    await app.inject({ method: "POST", url: "/api/v1/auth/oidc/google/callback", payload: {} });
    await app.inject({ method: "POST", url: "/api/v1/auth/oidc/microsoft/callback", payload: {} });
    await app.inject({ method: "POST", url: "/api/v1/auth/oidc/attacker-chosen/callback", payload: {} });

    const output = (await app.inject({ method: "GET", url: "/metrics" })).body;
    expect(output).toMatch(/mpc_sign_in_failed_total\{method="google",status="4\d\d"\} [1-9]/);
    // Microsoft was removed (0171): its path is an unknown provider like any other.
    expect(output).not.toContain('method="microsoft"');
    expect(output).toMatch(/mpc_sign_in_failed_total\{method="oidc_unknown",status="4\d\d"\} [1-9]/);
    expect(output).not.toContain("attacker-chosen");
  });

  it("does not count itself", async () => {
    await app.inject({ method: "GET", url: "/metrics" });
    await app.inject({ method: "GET", url: "/health/ready" });

    const output = (await app.inject({ method: "GET", url: "/metrics" })).body;
    // If scrapes show up as traffic, real load cannot be read.
    expect(output).not.toContain('route="/metrics"');
    expect(output).not.toContain('route="/health/ready"');
  });

  it("exposes how long the oldest Safe proposal has waited for signatures", async () => {
    // `proposed` is not a failure state, so the failure alert never sees it. A proposal nobody
    // signs stalls anchoring silently unless its age is visible.
    const transactionId = randomUUID();
    const proposalId = randomUUID();
    await fx.sql`
      INSERT INTO chain.transactions (id, intent_key, chain_id, state)
      VALUES (${transactionId}, ${`gauge:${transactionId}`}, 56, 'proposed')
    `;
    await fx.sql`
      INSERT INTO chain.anchor_proposals (
        id, transaction_id, chain_id, safe_address, contract_address,
        calldata, calldata_hash, created_at
      ) VALUES (
        ${proposalId}, ${transactionId}, 56, ${`0x${"ab".repeat(20)}`},
        ${`0x${"cc".repeat(20)}`}, '0xdeadbeef', ${`0x${"ee".repeat(32)}`}, now() - interval '2 hours'
      )
    `;

    try {
      const output = (await app.inject({ method: "GET", url: "/metrics" })).body;
      const line = /^mpc_anchor_proposal_oldest_age_seconds\{state="proposed"\} (\d+)$/m.exec(output);
      expect(line).not.toBeNull();
      expect(Number(line![1])).toBeGreaterThanOrEqual(7200);
    } finally {
      await fx.sql`DELETE FROM chain.anchor_proposals WHERE id = ${proposalId}`;
      await fx.sql`DELETE FROM chain.transactions WHERE id = ${transactionId}`;
    }
  });
});
