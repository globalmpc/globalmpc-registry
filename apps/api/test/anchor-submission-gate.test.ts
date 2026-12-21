import Fastify from "fastify";
import type postgres from "postgres";
import { expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { registerErrorHandler } from "../src/plugins/error-handler.js";
import type { Session } from "../src/plugins/session.js";
import { registerRegistryRoutes } from "../src/routes/registry.js";

const projectId = "00000000-0000-4000-8000-000000000001";
const batchId = "00000000-0000-4000-8000-000000000002";
const administrator: Session = {
  principal: "person",
  sessionId: "anchor-test-session",
  firstFactor: "email_code",
  secondFactor: "passkey",
  recoveryLimited: false,
  aal: "aal3",
  narrowedRoles: [],
  subjectId: "anchor-test-user",
  assuranceLevel: "high_assurance",
  roleBindings: [{ role: "administrator", scopeKind: "registry", organizationId: null, projectId: null }],
  projectIds: [],
};

it.each([
  { CHAIN_ID: "31337", ANCHOR_SUBMISSIONS_ENABLED: "false" },
  { CHAIN_ID: "56", ANCHOR_SUBMISSION_CHAIN_ID: "56", CRE_CHAIN_ID: "56" },
])("rejects disabled Anchor mutations after checking permissions on $CHAIN_ID", async (env) => {
  const app = Fastify();
  const config = loadConfig({
    PORT: "3001",
    DATABASE_URL: "postgres://postgres@localhost:5432/mpc_test",
    WEB_ORIGIN: "http://localhost:3000",
    SESSION_SECRET: "a".repeat(32),
    ...env,
  });
  const sql = {
    begin: async (run: (tx: (parts: TemplateStringsArray) => Promise<unknown[]>) => Promise<unknown>) =>
      run(async (parts) => {
        if (parts[0]?.startsWith("SELECT set_config")) return [];
        if (parts[0]?.startsWith("SELECT id FROM core.projects")) return [{ id: projectId }];
        throw new Error("Unexpected database access while Anchor mutations are disabled");
      }),
  } as unknown as postgres.Sql;

  app.addHook("onRequest", async (request) => {
    request.session = request.headers.authorization === "Bearer administrator"
      ? administrator : { ...administrator, roleBindings: [] };
  });
  await registerErrorHandler(app);
  await registerRegistryRoutes(app, sql, config);
  try {
    for (const [url, payload] of [
      ["/api/v1/anchor-batches", { projectId }],
      [`/api/v1/anchor-batches/${batchId}/resubmit`, {}],
    ] as const) {
      const submit = (role: string) => app.inject({
        method: "POST", url, payload,
        headers: { authorization: `Bearer ${role}`, "idempotency-key": "anchor-submission-test" },
      });
      const denied = await submit("reader");
      expect(denied.statusCode, denied.body).toBe(403);
      const unavailable = await submit("administrator");
      expect(unavailable.statusCode, unavailable.body).toBe(503);
      expect(unavailable.json().code).toBe("ANCHOR_SUBMISSIONS_UNAVAILABLE");
    }
  } finally {
    await app.close();
  }
});
