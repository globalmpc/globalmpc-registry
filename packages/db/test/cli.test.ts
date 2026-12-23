import { afterEach, beforeEach, expect, it, vi } from "vitest";
const s = vi.hoisted(() => ({
  sql: Object.assign(vi.fn(), { end: vi.fn() }),
  migrate: vi.fn(),
  roles: vi.fn(),
  rollback: vi.fn(),
  git: vi.fn(),
  list: vi.fn(),
}));
vi.mock("postgres", () => ({ default: () => s.sql }));
vi.mock("../src/migrate.js", () => ({
  runMigrations: s.migrate,
  listMigrations: s.list,
}));
// `ensureLoginRoles` is the part that needs a database; `loginPasswordsFromDsns` is pure, and
// the point of these cases is what the CLI does with what it reads out of a DSN, so it stays
// real — a stub would only assert that the CLI calls a stub.
vi.mock("../src/login-roles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/login-roles.js")>()),
  ensureLoginRoles: s.roles,
}));
vi.mock("../src/rollback-check.js", () => ({
  checkMigrationRollback: s.rollback,
}));
vi.mock("node:child_process", () => ({ execFileSync: s.git }));
const exitCode = process.exitCode;
beforeEach(() => {
  vi.resetModules();
  for (const f of [s.sql, s.sql.end, s.migrate, s.roles, s.rollback, s.git, s.list])
    f.mockReset();
  vi.stubEnv("DATABASE_URL", "postgres://local/test");
  process.exitCode = 0;
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  vi.spyOn(process, "exit").mockImplementation((code) => {
    throw new Error(`exit:${code}`);
  });
});
afterEach(() => {
  process.exitCode = exitCode;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
it.each([["001.sql"], []])(
  "reports applied migrations or a clean schema (%j)",
  async (...migrations) => {
    s.migrate.mockResolvedValue(migrations);
    await import("../src/cli.js");
    expect(s.migrate).toHaveBeenCalledWith(s.sql);
    expect(s.sql.end).toHaveBeenCalledOnce();
    expect(process.stdout.write).toHaveBeenCalledWith(
      migrations.length
        ? `Applied: ${migrations.join(", ")}\n`
        : "No migrations to apply\n",
    );
  },
);
it.each([
  ["develop", "97", "INSERT"],
  ["develop", "5611", "DELETE"],
  ["production", "97", "DELETE"],
  ["develop", "56", "DELETE"],
])("configures the Google wallet policy for %s on chain %s", async (stage, chain, statement) => {
  vi.stubEnv("DEPLOY_ENVIRONMENT", stage);
  vi.stubEnv("CHAIN_ID", chain);
  s.migrate.mockResolvedValue([]);
  await import("../src/cli.js");
  expect(s.sql).toHaveBeenCalledWith([expect.stringContaining(statement)]);
});
it("refuses migrations without a database URL", async () => {
  vi.stubEnv("DATABASE_URL", "");
  await expect(import("../src/cli.js")).rejects.toThrow("exit:1");
  expect(s.migrate).not.toHaveBeenCalled();
});
it("creates login roles without printing either password", async () => {
  vi.stubEnv("APP_DB_PASSWORD", "app-secret");
  vi.stubEnv("WORKER_DB_PASSWORD", "worker-secret");
  s.roles.mockResolvedValue({ created: ["mpc_app_login"], clearedBypassRls: [], warnings: [] });
  await import("../src/login-roles-cli.js");
  expect(s.roles).toHaveBeenCalledWith(
    s.sql,
    { appPassword: "app-secret", workerPassword: "worker-secret" },
    { app: "mpc_app_login", worker: "mpc_worker_login" },
  );
  const log = vi.mocked(process.stdout.write).mock.calls.flat().join("");
  expect(log).toContain("mpc_app_login");
  expect(log).not.toContain("secret");
  expect(s.sql.end).toHaveBeenCalledOnce();
});
it("prints login role warnings on stderr and in the result", async () => {
  vi.stubEnv("APP_DB_PASSWORD", "app-secret");
  vi.stubEnv("WORKER_DB_PASSWORD", "worker-secret");
  const warning = "Not permitted to turn off log_statement for this run";
  s.roles.mockResolvedValue({ created: [], clearedBypassRls: [], warnings: [warning] });
  await import("../src/login-roles-cli.js");
  expect(process.stderr.write).toHaveBeenCalledWith(`Login roles warning — ${warning}\n`);
  const log = vi.mocked(process.stdout.write).mock.calls.flat().join("");
  expect(JSON.parse(log)).toEqual({
    msg: "login-roles.ready",
    roles: { app: "mpc_app_login", worker: "mpc_worker_login" },
    created: [],
    clearedBypassRls: [],
    warnings: [warning],
  });
  expect(process.exitCode).toBe(0);
});
it("records a login role whose BYPASSRLS this run cleared", async () => {
  // Taking an attribute off a deployed role is a privilege change. It belongs in the deploy log,
  // not inferred later from a behaviour difference.
  vi.stubEnv("APP_DB_PASSWORD", "app-secret");
  vi.stubEnv("WORKER_DB_PASSWORD", "worker-secret");
  s.roles.mockResolvedValue({ created: [], clearedBypassRls: ["mpc_worker_login"], warnings: [] });

  await import("../src/login-roles-cli.js");

  const log = vi.mocked(process.stdout.write).mock.calls.flat().join("");
  expect(JSON.parse(log).clearedBypassRls).toEqual(["mpc_worker_login"]);
  expect(process.exitCode).toBe(0);
});
it("creates the role names this environment configured, and says which", async () => {
  // The same two variables cdk/lib/config.ts checks each service's DSN against. If this step
  // ignored them, a deploy that set them would fail synth looking for roles nothing created.
  vi.stubEnv("APP_DB_PASSWORD", "app-secret");
  vi.stubEnv("WORKER_DB_PASSWORD", "worker-secret");
  vi.stubEnv("API_DATABASE_ROLE", " registry_app ");
  vi.stubEnv("WORKER_DATABASE_ROLE", "registry_worker");
  s.roles.mockResolvedValue({ created: ["registry_app"], clearedBypassRls: [], warnings: [] });

  await import("../src/login-roles-cli.js");

  expect(s.roles).toHaveBeenCalledWith(
    s.sql,
    { appPassword: "app-secret", workerPassword: "worker-secret" },
    { app: "registry_app", worker: "registry_worker" },
  );
  const log = vi.mocked(process.stdout.write).mock.calls.flat().join("");
  expect(JSON.parse(log).roles).toEqual({ app: "registry_app", worker: "registry_worker" });
  expect(log).not.toContain("secret");
});
it("falls back to the defaults when a role variable is blank", async () => {
  vi.stubEnv("APP_DB_PASSWORD", "app-secret");
  vi.stubEnv("WORKER_DB_PASSWORD", "worker-secret");
  vi.stubEnv("API_DATABASE_ROLE", "   ");
  s.roles.mockResolvedValue({ created: [], clearedBypassRls: [], warnings: [] });

  await import("../src/login-roles-cli.js");

  expect(s.roles).toHaveBeenCalledWith(
    s.sql,
    expect.anything(),
    { app: "mpc_app_login", worker: "mpc_worker_login" },
  );
});
it("reports login role creation errors and closes the connection", async () => {
  vi.stubEnv("APP_DB_PASSWORD", "a");
  vi.stubEnv("WORKER_DB_PASSWORD", "b");
  s.roles.mockRejectedValue(new Error("Role denied"));
  await import("../src/login-roles-cli.js");
  expect(process.exitCode).toBe(1);
  expect(process.stderr.write).toHaveBeenCalledWith(
    expect.stringContaining("Role denied"),
  );
  expect(s.sql.end).toHaveBeenCalledOnce();
});
it("requires one complete pair of inputs before connecting", async () => {
  vi.stubEnv("APP_DB_PASSWORD", "");
  vi.stubEnv("WORKER_DB_PASSWORD", "");
  await expect(import("../src/login-roles-cli.js")).rejects.toThrow("exit:1");
  expect(process.stderr.write).toHaveBeenCalledWith(
    expect.stringContaining(
      "APP_DB_PASSWORD and WORKER_DB_PASSWORD (or API_DATABASE_URL and WORKER_DATABASE_URL)",
    ),
  );
  expect(s.roles).not.toHaveBeenCalled();
});
/**
 * What the deploy does (`docker/migrate-task.sh`): no password variables at all, just the DSNs
 * the services will connect with. The role gets the password its own service is about to use,
 * so the two cannot drift apart.
 */
it("takes each role's password out of its service DSN", async () => {
  const appPassword = "a".repeat(32);
  const workerPassword = "w".repeat(32);
  vi.stubEnv("API_DATABASE_URL", `postgres://mpc_app_login:${appPassword}@local/test`);
  vi.stubEnv("WORKER_DATABASE_URL", `postgres://mpc_worker_login:${workerPassword}@local/test`);
  s.roles.mockResolvedValue({ created: [], clearedBypassRls: [], warnings: [] });
  await import("../src/login-roles-cli.js");
  expect(s.roles).toHaveBeenCalledWith(
    s.sql,
    { appPassword, workerPassword },
    { app: "mpc_app_login", worker: "mpc_worker_login" },
  );
  const log = vi.mocked(process.stdout.write).mock.calls.flat().join("");
  expect(log).not.toContain(appPassword);
  expect(log).not.toContain(workerPassword);
});
it("prefers the explicit passwords when both sources are given", async () => {
  vi.stubEnv("APP_DB_PASSWORD", "app-secret");
  vi.stubEnv("WORKER_DB_PASSWORD", "worker-secret");
  vi.stubEnv("API_DATABASE_URL", `postgres://mpc_app_login:${"a".repeat(32)}@local/test`);
  vi.stubEnv("WORKER_DATABASE_URL", `postgres://mpc_worker_login:${"w".repeat(32)}@local/test`);
  s.roles.mockResolvedValue({ created: [], clearedBypassRls: [], warnings: [] });
  await import("../src/login-roles-cli.js");
  expect(s.roles).toHaveBeenCalledWith(
    s.sql,
    { appPassword: "app-secret", workerPassword: "worker-secret" },
    { app: "mpc_app_login", worker: "mpc_worker_login" },
  );
});
/**
 * The production deploy that prompted the step failed exactly here. Refused before connecting:
 * resetting the owner's password would have "succeeded" and left the worker login unmade.
 */
it("refuses a DSN naming another role, before touching the database", async () => {
  const password = "a".repeat(32);
  vi.stubEnv("API_DATABASE_URL", `postgres://mpc_registry_prd:${password}@local/test`);
  vi.stubEnv("WORKER_DATABASE_URL", `postgres://mpc_worker_login:${password}@local/test`);
  await expect(import("../src/login-roles-cli.js")).rejects.toThrow("exit:1");
  expect(s.roles).not.toHaveBeenCalled();
  const errors = vi.mocked(process.stderr.write).mock.calls.flat().join("");
  expect(errors).toContain("API_DATABASE_URL does not connect as");
  expect(errors).not.toContain(password);
});
/**
 * The CLI hands `loginPasswordsFromDsns` the admin DSN it is about to connect with, so a DSN
 * copied from another environment is refused here rather than resetting this database's role to
 * that environment's password. The role names are the same everywhere, so nothing else catches it.
 */
it("refuses a DSN addressing a different database, before touching this one", async () => {
  const password = "a".repeat(32);
  vi.stubEnv("API_DATABASE_URL", `postgres://mpc_app_login:${password}@other.internal:5432/mpc_registry_dev`);
  vi.stubEnv("WORKER_DATABASE_URL", `postgres://mpc_worker_login:${password}@local/test`);
  await expect(import("../src/login-roles-cli.js")).rejects.toThrow("exit:1");
  expect(s.roles).not.toHaveBeenCalled();
  const errors = vi.mocked(process.stderr.write).mock.calls.flat().join("");
  expect(errors).toContain("API_DATABASE_URL addresses host");
  expect(errors).not.toContain(password);
});
it("reads and sorts only SQL files from the base ref before checking rollback", async () => {
  vi.stubEnv("MIGRATION_BASE_REF", "base-ref");
  s.git.mockImplementation((_exe, args) =>
    args.includes("rev-parse")
      ? "/repo\n"
      : args.includes("ls-tree")
        ? "002.sql\nREADME.md\n001.sql\n"
        : "SELECT 1;",
  );
  s.list.mockReturnValue([{ name: "001.sql", sql: "SELECT 1;" }]);
  s.rollback.mockResolvedValue({
    previous: ["001.sql", "002.sql"],
    forward: ["003.sql"],
    reapplied: ["003.sql"],
  });
  await import("../src/rollback-check-cli.js");
  expect(s.rollback).toHaveBeenCalledWith({
    adminUrl: "postgres://local/test",
    previous: [
      { name: "001.sql", sql: "SELECT 1;" },
      { name: "002.sql", sql: "SELECT 1;" },
    ],
    current: [{ name: "001.sql", sql: "SELECT 1;" }],
  });
  expect(process.stdout.write).toHaveBeenCalledWith(
    expect.stringContaining("Forward on a populated copy: 003.sql"),
  );
});
it("reports a rollback failure with a failing exit", async () => {
  vi.stubEnv("MIGRATION_BASE_REF", "bad");
  s.git.mockImplementation(() => {
    throw new Error("Unknown ref");
  });
  await expect(import("../src/rollback-check-cli.js")).rejects.toThrow(
    "exit:1",
  );
  expect(process.stderr.write).toHaveBeenCalledWith(
    expect.stringContaining("Unknown ref"),
  );
});
it("requires a migration base ref", async () => {
  vi.stubEnv("MIGRATION_BASE_REF", "");
  await expect(import("../src/rollback-check-cli.js")).rejects.toThrow(
    "exit:1",
  );
  expect(s.git).not.toHaveBeenCalled();
});
