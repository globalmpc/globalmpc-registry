import postgres from "postgres";
import {
  DEFAULT_LOGIN_ROLE_NAMES,
  ensureLoginRoles,
  LoginRoleError,
  loginPasswordsFromDsns,
  type LoginRolePasswords,
} from "./login-roles.js";

/**
 * Login role creation runner.
 *
 * Run once after migrations, before the API and worker start. Safe to re-run —
 * creates the roles if missing, and otherwise only resets their passwords.
 *
 * `API_DATABASE_ROLE`/`WORKER_DATABASE_ROLE` name the roles, and are the same two variables
 * `cdk/lib/config.ts` checks each service's DSN against. Set them here and at deploy time from
 * one place, or the deploy will look for roles this run did not make.
 *
 * Two ways to supply the passwords:
 *
 * - `API_DATABASE_URL`/`WORKER_DATABASE_URL`, the DSNs the services themselves connect with.
 *   This is what the deploy uses (`docker/migrate-task.sh`): the pipeline already writes those
 *   two values into each service's secret, so reading the password out of them leaves one source
 *   of truth and no way for the role and the service to end up with different passwords.
 * - `APP_DB_PASSWORD`/`WORKER_DB_PASSWORD`, for a hand-run bootstrap where the DSNs are being
 *   composed *from* the passwords rather than the other way round.
 *
 * The explicit pair wins when both are given, so a hand-run can always say exactly what it means.
 */

const url = process.env["DATABASE_URL"];
const appPassword = process.env["APP_DB_PASSWORD"];
const workerPassword = process.env["WORKER_DB_PASSWORD"];
const appDsn = process.env["API_DATABASE_URL"];
const workerDsn = process.env["WORKER_DATABASE_URL"];
const names = {
  app: process.env["API_DATABASE_ROLE"]?.trim() || DEFAULT_LOGIN_ROLE_NAMES.app,
  worker: process.env["WORKER_DATABASE_ROLE"]?.trim() || DEFAULT_LOGIN_ROLE_NAMES.worker,
};

const fromPasswords = (appPassword ?? "") !== "" && (workerPassword ?? "") !== "";
const fromDsns = (appDsn ?? "") !== "" && (workerDsn ?? "") !== "";

if (!url || (!fromPasswords && !fromDsns)) {
  const missing = [
    ["DATABASE_URL", url],
    // Named as a pair: half of either pair is not a usable input, and reporting the one absent
    // half would suggest the run is a variable away from working when it is a pair away.
    ["APP_DB_PASSWORD and WORKER_DB_PASSWORD (or API_DATABASE_URL and WORKER_DATABASE_URL)",
      fromPasswords || fromDsns ? "set" : ""],
  ]
    .filter(([, value]) => (value ?? "") === "")
    .map(([name]) => name);
  process.stderr.write(`Missing environment variables — ${missing.join(", ")}\n`);
  process.exit(1);
}

let passwords: LoginRolePasswords;
try {
  passwords = fromPasswords
    ? { appPassword: appPassword as string, workerPassword: workerPassword as string }
    // The admin DSN goes in so each service DSN can be made to prove it addresses this same
    // database — the role names are identical in every environment, so nothing else would catch
    // a DSN copied from another one.
    : loginPasswordsFromDsns(
        { app: appDsn as string, worker: workerDsn as string },
        names,
        url,
      );
} catch (error) {
  // A DSN that names the wrong role, carries no password or does not parse. The message never
  // quotes the DSN, so it is safe in the deploy log.
  process.stderr.write(
    `Login role creation failed — ${error instanceof LoginRoleError ? error.message : String(error)}\n`,
  );
  process.exit(1);
}

const sql = postgres(url as string, { onnotice: () => {} });

try {
  const { created, clearedBypassRls, warnings } = await ensureLoginRoles(sql, passwords, names);
  // Warnings name settings and their values only.
  for (const warning of warnings) process.stderr.write(`Login roles warning — ${warning}\n`);
  // Never print passwords. Record only the role names and what was created — `roles` so a run
  // against an environment with its own names says which ones it used, since a mismatch with
  // the deploy's API_DATABASE_ROLE/WORKER_DATABASE_ROLE is otherwise invisible until synth.
  // `clearedBypassRls` names any role this run took BYPASSRLS off, which is a privilege change
  // worth seeing in the deploy log rather than inferring from a later behaviour difference.
  process.stdout.write(
    `${JSON.stringify({
      msg: "login-roles.ready",
      roles: names,
      created,
      clearedBypassRls,
      warnings,
    })}\n`,
  );
} catch (error) {
  const message = error instanceof LoginRoleError ? error.message : String(error);
  process.stderr.write(`Login role creation failed — ${message}\n`);
  process.exitCode = 1;
} finally {
  await sql.end();
}
