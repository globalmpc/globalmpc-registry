import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import type postgres from "postgres";
import { readConnectingRole, type ConnectingRole } from "./connecting-role.js";

export type { ConnectingRole } from "./connecting-role.js";

/**
 * Creates login roles that can connect.
 *
 * The `mpc_app` and `mpc_worker` roles created by migrations are NOLOGIN. They hold the
 * privilege boundary; the members that can connect are kept separate.
 *
 * **There is a reason this is code, not a SQL file.** Deployments cannot mount repository files
 * into containers — a compose-based deploy platform may rewrite relative bind mounts in compose to absolute host paths,
 * and the repository is not at that path. Code running inside the same image needs no mount,
 * and since the `$$` PL/pgSQL block never passes through a shell, quoting problems disappear too.
 *
 * **Passwords are reset every time.** If creation were only attempted and skipped when the role
 * already exists, a password regenerated on redeploy would not take effect and the API could not
 * connect — and the cause would show up only as "authentication failed", making it hard to find.
 *
 * **The plaintext password never reaches the server.** Only a SCRAM-SHA-256 verifier computed
 * here is sent, which the server stores as is. Sending the password itself — even as a bound
 * parameter — puts it in the DB log as `DETAIL: parameters: $2 = '…'` whenever statement or
 * duration logging is on, and Aurora exports that log to CloudWatch. The worker login reads every
 * project's queues through the policies of migration 0177, so that would be a far-reaching
 * credential in a widely read place.
 *
 * Called over the migration connection: a superuser, or an admin holding what
 * `connectingRoleProblem` lists.
 */

export interface LoginRolePasswords {
  readonly appPassword: string;
  readonly workerPassword: string;
}

export class LoginRoleError extends Error {
  readonly code = "LOGIN_ROLE_INVALID";
}

/**
 * The login role names, which an environment may change.
 *
 * The *parent* roles are not configurable: `mpc_app` and `mpc_worker` are created by the
 * migrations and named in their grants, so they are part of the schema. The members that
 * connect are not — a database whose roles were made by some other tool already has its own
 * names for them, and `API_DATABASE_ROLE`/`WORKER_DATABASE_ROLE` in `cdk/lib/config.ts` let a
 * deploy say so. Those two settings used to narrow the synth-time check only, while this file
 * could create nothing but the pair below; an environment that set them got a deploy that
 * checked for roles nothing here would ever make.
 */
export interface LoginRoleNames {
  readonly app: string;
  readonly worker: string;
}

export const DEFAULT_LOGIN_ROLE_NAMES: LoginRoleNames = {
  app: "mpc_app_login",
  worker: "mpc_worker_login",
};

/**
 * Unquoted PostgreSQL identifiers, which is all this file will interpolate.
 *
 * Role names reach `CREATE ROLE`, `GRANT`, `ALTER ROLE ... NOBYPASSRLS` and
 * `ALTER ROLE ... PASSWORD` as text, because none of those accepts a bound parameter for an
 * identifier. While the names were two constants their shape was a fact of the type; now that a
 * deploy chooses them it has to be a checked one. Lower case only, because an unquoted
 * identifier is folded to lower case by the server and a name that does not survive that would
 * silently address a different role; 63 bytes is `NAMEDATALEN - 1`, past which the server
 * truncates — same problem.
 */
const ROLE_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

/**
 * A checked name as a quoted identifier.
 *
 * `ROLE_NAME` already guarantees no `"` can appear, so this adds no escaping question; it is
 * here because an unquoted identifier may not be a reserved word. `CREATE ROLE select LOGIN`
 * is a syntax error, and a name an environment is allowed to choose should not have a list of
 * forbidden words that changes with the server version. Quoting makes every name the regex
 * accepts usable, and since the regex is lower-case only, `"name"` addresses exactly the role
 * unquoted `name` folds to.
 */
function quoted(name: string): string {
  return `"${name}"`;
}

/** The role name, or a `LoginRoleError` naming what is wrong with it. */
export function checkedRoleName(role: string, what: string): string {
  if (!ROLE_NAME.test(role)) {
    throw new LoginRoleError(
      `${what} is not a usable role name: ${JSON.stringify(role)}. Lower-case ASCII letters, ` +
        "digits and underscores, starting with a letter or underscore, at most 63 characters.",
    );
  }
  return role;
}

/**
 * The NOLOGIN parents migrations 0002 and 0012 create and grant to. They belong to the schema,
 * are never created here, and may not be named as a login role in either position: the run skips
 * creation for a role that already exists, so naming one would put a password on a privileged
 * parent and report success, while the DSN that then tries to connect as it is refused for being
 * NOLOGIN.
 */
const PARENT_ROLES = ["mpc_app", "mpc_worker"] as const;

/** Both names, checked, and refused when they are the same role or one of the fixed parents. */
export function checkedLoginRoleNames(names: LoginRoleNames): LoginRoleNames {
  const app = checkedRoleName(names.app, "The application login role");
  const worker = checkedRoleName(names.worker, "The worker login role");
  for (const [what, name] of [
    ["application", app],
    ["worker", worker],
  ] as const) {
    if ((PARENT_ROLES as readonly string[]).includes(name)) {
      throw new LoginRoleError(
        `The ${what} login role is ${JSON.stringify(name)}, which is one of the parent roles ` +
          `the migrations create (${PARENT_ROLES.join(", ")}). Those hold the grants and are ` +
          "NOLOGIN by design; name a member that connects instead.",
      );
    }
  }
  if (app === worker) {
    throw new LoginRoleError(
      `The application and worker login roles are both ${JSON.stringify(app)}. They need ` +
        "different passwords and different privileges (the worker inherits mpc_worker, the " +
        "application mpc_app), so one role cannot be both.",
    );
  }
  return { app, worker };
}

/**
 * The shortest password accepted. The security of a logged or leaked verifier rests on this: a
 * SCRAM verifier holds StoredKey = H(ClientKey) and ServerKey, neither of which yields ClientKey,
 * so it cannot log in, and the only attack on it is guessing the password offline. 32 random
 * characters (`openssl rand -hex 32` gives 64) put that out of reach.
 */
export const MIN_PASSWORD_LENGTH = 32;

/** PostgreSQL's own default (`scram_iterations`); the generated passwords are 256-bit anyway. */
const SCRAM_ITERATIONS = 4096;

const BASE64 = "[A-Za-z0-9+/]+={0,2}";
const SCRAM_VERIFIER = new RegExp(`^SCRAM-SHA-256\\$[1-9][0-9]*:${BASE64}\\$${BASE64}:${BASE64}$`);

/**
 * The verifier PostgreSQL itself would store for `password` (RFC 5802 / RFC 7677).
 *
 * The server and every client run the password through SASLprep first. For ASCII it is the
 * identity, so hashing the raw bytes here matches; for anything else this would have to
 * reimplement SASLprep exactly, and a mismatch would only show up as "authentication failed".
 * Generated passwords are hex, so non-ASCII is refused instead.
 */
export function scramSha256Verifier(
  password: string,
  salt: Buffer = randomBytes(16),
  iterations: number = SCRAM_ITERATIONS,
): string {
  if (!/^[\x20-\x7e]+$/.test(password)) {
    throw new LoginRoleError("Passwords must be printable ASCII");
  }
  const salted = pbkdf2Sync(password, salt, iterations, 32, "sha256");
  const clientKey = createHmac("sha256", salted).update("Client Key").digest();
  const storedKey = createHash("sha256").update(clientKey).digest("base64");
  const serverKey = createHmac("sha256", salted).update("Server Key").digest("base64");
  return `SCRAM-SHA-256$${iterations}:${salt.toString("base64")}$${storedKey}:${serverKey}`;
}

/**
 * `ALTER ROLE ... PASSWORD` does not accept parameter binding, so the verifier is embedded as a
 * literal. It can hold only base64 characters, `$`, `:` and digits — no quote can appear — and
 * the regex makes that a checked fact rather than an assumption. The role name is checked the
 * same way, by `checkedRoleName`, which admits no quote either, so there is no
 * identifier-injection path on that side.
 */
export function alterRolePasswordStatement(role: string, verifier: string): string {
  const name = checkedRoleName(role, "The login role");
  if (!SCRAM_VERIFIER.test(verifier)) {
    throw new LoginRoleError("Refusing to embed a malformed SCRAM verifier");
  }
  return `ALTER ROLE ${quoted(name)} WITH PASSWORD '${verifier}'`;
}

/**
 * Each login role and the NOLOGIN role it is created into.
 *
 * The parents come from the migrations, so they are fixed; only the members vary.
 */
export function loginRolePairs(
  names: LoginRoleNames = DEFAULT_LOGIN_ROLE_NAMES,
): readonly (readonly [string, string])[] {
  const checked = checkedLoginRoleNames(names);
  return [
    [checked.app, PARENT_ROLES[0]],
    [checked.worker, PARENT_ROLES[1]],
  ];
}

/** A service DSN and the login role the deploy expects it to connect as. */
export interface LoginRoleDsns {
  readonly app: string;
  readonly worker: string;
}

/**
 * The passwords the two login roles must end up with, read out of the DSNs the services will use.
 *
 * The deploy already holds those DSNs — the pipeline writes them into each service's secret — so
 * taking the passwords from there rather than from a second pair of variables leaves one source
 * of truth. Two sources can disagree, and the way they disagree is silent: the roles get one
 * password, the services connect with another, and the failure arrives as `password
 * authentication failed` on a container that was fine before the deploy.
 *
 * Two things are checked before any password is read, because both of them end with this run
 * setting a password on a role it should not have touched and reporting success.
 *
 * **The role.** Checked here as well as at synth (`cdk/lib/service-support.ts`). Synth sees what
 * the environment says; this sees what the run is about to act on, in the task that will act on
 * it. A DSN naming some other role — the database owner, say — would otherwise have the run reset
 * *that* role's password while leaving the login the services use unmade.
 *
 * **The target.** The DSN has to address the same host, port and database as the admin connection
 * this run is using. The role names default to the same two strings in every environment, so a
 * DSN copied from another one passes every other check: a development `API_DATABASE_URL` pasted
 * into production names `mpc_app_login`, carries a long password, and would install a credential
 * known to development operators on the production role — while the API itself still connects to
 * development. Nothing later would report it.
 *
 * Host comparison is exact apart from case. A cluster reached through an alias has to be written
 * as the endpoint the task itself connects to; there is no bypass, because a bypass is what the
 * copied DSN would use.
 */
export function loginPasswordsFromDsns(
  dsns: LoginRoleDsns,
  names: LoginRoleNames = DEFAULT_LOGIN_ROLE_NAMES,
  adminUrl?: string,
): LoginRolePasswords {
  const checked = checkedLoginRoleNames(names);
  /** `postgres://` carries no port when it is the default. Compare what each DSN means, not says. */
  const target = (url: URL) => ({
    host: url.hostname.toLowerCase(),
    port: url.port === "" ? "5432" : url.port,
    database: decodeURIComponent(url.pathname.replace(/^\//, "")),
  });
  const parse = (dsn: string, variable: string): URL => {
    try {
      return new URL(dsn);
    } catch {
      throw new LoginRoleError(
        `${variable} is not a valid URL. A raw '%' or '#' in the password has to be ` +
          "percent-encoded — '%' as '%25', '#' as '%23'. The value is not shown.",
      );
    }
  };
  // Undefined only in a hand-run that passes no admin DSN; the deploy always passes one.
  const admin = adminUrl === undefined ? undefined : target(parse(adminUrl, "DATABASE_URL"));
  const read = (dsn: string, variable: string, expected: string): string => {
    const url = parse(dsn, variable);
    // Never quotes the username. A DSN written without the colon that separates it from the
    // password puts the whole credential in this field, and this message reaches the deploy log.
    if (decodeURIComponent(url.username) !== expected) {
      throw new LoginRoleError(
        `${variable} does not connect as ${JSON.stringify(expected)}, the role this run creates. ` +
          "Setting the password of a role the services do not use would leave them unable to " +
          "connect. Correct the DSN's user, or name the role the services use in " +
          `${variable.startsWith("API") ? "API" : "WORKER"}_DATABASE_ROLE. The DSN is not shown.`,
      );
    }
    if (admin !== undefined) {
      const mine = target(url);
      // Host, port and database are not credentials, so naming them is what makes this
      // diagnosable — it is exactly the difference between the two environments.
      for (const field of ["host", "port", "database"] as const) {
        if (mine[field] !== admin[field]) {
          throw new LoginRoleError(
            `${variable} addresses ${field} ${JSON.stringify(mine[field])}, but this run is ` +
              `connected to ${JSON.stringify(admin[field])}. The login role names are the same ` +
              "in every environment, so a DSN copied from another one would otherwise pass every " +
              "other check and set this database's role to that environment's password. Point " +
              "the DSN at the database being migrated, writing the endpoint the task connects " +
              "to rather than an alias of it.",
          );
        }
      }
    }
    if (url.password === "") {
      throw new LoginRoleError(
        `${variable} carries no password. The login roles authenticate with one, so the DSN has ` +
          "to hold it. Generate one with `openssl rand -hex 32`. The value is not shown.",
      );
    }
    return decodeURIComponent(url.password);
  };
  return {
    appPassword: read(dsns.app, "API_DATABASE_URL", checked.app),
    workerPassword: read(dsns.worker, "WORKER_DATABASE_URL", checked.worker),
  };
}

const GRANTED_SCHEMAS = ["core", "chain", "audit"] as const;

/**
 * The ADMIN OPTION rules below are those of the PG16 role-administration change; before 16 a
 * CREATEROLE role could administer any non-superuser role and these checks would not describe it.
 */
const NON_SUPERUSER_MIN_SERVER_VERSION = 160000;

/** What the connecting role holds over the objects this run touches, and what those roles are. */
export interface LoginRoleGrants {
  /**
   * Per login role: whether it exists, ADMIN OPTION on it and on its parent, and — for one that
   * already exists — what it is. A role this run did not create is not known to be a member of
   * the parent whose grants the deploy expects, nor to be ordinary: `isSuper`, `canLogin`,
   * `inheritsParent` and `inheritsForeignParent` are read so `loginRoleProblem` can refuse one
   * that is not.
   */
  readonly roles: readonly {
    readonly role: string;
    readonly parent: string;
    readonly exists: boolean;
    readonly adminOnRole: boolean;
    readonly adminOnParent: boolean;
    readonly bypassRls: boolean;
    readonly isSuper: boolean;
    readonly canLogin: boolean;
    /**
     * Whether the parent's privileges are the role's own, without `SET ROLE`.
     *
     * `USAGE`, not `MEMBER`. A membership granted `WITH INHERIT FALSE`, or held by a `NOINHERIT`
     * role, is a membership that carries nothing: table GRANTs and RLS policy role matching
     * (`TO mpc_worker`) both read the inherited sense, so such a login has neither the
     * migrations' grants nor 0176/0177's policies.
     */
    readonly inheritsParent: boolean;
    /**
     * The other login role's parent, when this role belongs to it too — `MEMBER`, so a
     * `SET ROLE` away counts as much as inheritance. Null when it does not.
     */
    readonly inheritsForeignParent: string | null;
  }[];
  /** Schemas on which the role cannot grant USAGE. */
  readonly schemasWithoutGrantOption: readonly string[];
}

/**
 * Why an existing role must not be used as a login role, or null if all of them may be.
 *
 * Separate from `connectingRoleProblem`, which asks what the *admin* may do: these are facts
 * about the roles being handed the deploy's credentials, and they hold however privileged the
 * connection is. A superuser bootstrap is exactly the case where nothing else would notice.
 *
 * A role this run creates is a fresh `LOGIN` member of the right parent by construction. One that
 * already exists was made by something else, and four shapes have to be refused rather than
 * given a password:
 * - a superuser, which is exempt from every policy — the bypass this run deliberately does not
 *   grant, arriving by another door, and one `ALTER ROLE ... NOBYPASSRLS` cannot take away;
 * - a `NOLOGIN` role, which the deploy's DSN can never connect as — the run would report success
 *   and the failure would surface far from its cause;
 * - a role that does not *inherit* its parent, which has none of the grants migrations 0002 and
 *   0012 wrote, so every query it makes fails on privileges the preflight said were in place;
 * - a role that belongs to the *other* login's parent as well as its own. `checkedLoginRoleNames`
 *   refuses `app === worker` because the two sit on opposite sides of the RLS boundary, but two
 *   distinct names reproduce that hazard exactly when one role is in both: an API login that
 *   reaches mpc_worker takes 0177's permissive `TO mpc_worker ... USING (true)` policies with it
 *   and reads every project's rows whatever the request actor is.
 */
export function loginRoleProblem(grants: LoginRoleGrants): string | null {
  const refusals: string[] = [];
  for (const entry of grants.roles) {
    if (!entry.exists) continue;
    if (entry.isSuper) {
      refusals.push(
        `${entry.role} is a superuser, so it is exempt from every row-level security policy ` +
          "and no attribute this run clears would bind it",
      );
    }
    if (!entry.canLogin) {
      refusals.push(`${entry.role} is NOLOGIN, so nothing could connect as it`);
    }
    if (!entry.inheritsParent) {
      refusals.push(
        `${entry.role} does not inherit ${entry.parent} — it is either not a member or a member ` +
          "WITH INHERIT FALSE, so it holds none of the grants the migrations wrote for it",
      );
    }
    if (entry.inheritsForeignParent !== null) {
      refusals.push(
        `${entry.role} also belongs to ${entry.inheritsForeignParent}, the other login's parent, ` +
          "so it would hold both sides of the RLS boundary at once",
      );
    }
  }
  if (refusals.length === 0) return null;
  return (
    `Refusing to hand the deploy's credentials to a role that is not what it must be: ` +
    `${refusals.join("; ")}. Drop or correct the role, or name a different one.`
  );
}

/**
 * Why the connecting role cannot finish the run, or null if it can.
 *
 * A superuser can do everything. Otherwise PostgreSQL 16+ asks for (checked on 17; the rules are
 * those of the PG16 role-administration change):
 * - CREATEROLE, to create or alter roles at all;
 * - ADMIN OPTION on an existing login role, to change its password or attributes — a role created
 *   in this run grants it to its creator automatically;
 * - ADMIN OPTION on `mpc_app`/`mpc_worker` for `CREATE ROLE ... IN ROLE`; membership alone is
 *   refused;
 * - USAGE WITH GRANT OPTION (or ownership) on core, chain and audit;
 * - BYPASSRLS itself, but only to *clear* it from a login role that still carries it. Neither
 *   login role is created with it, so a first run never needs it. Asking for it unconditionally
 *   is what shut this run out of Aurora, whose master role is NOSUPERUSER without BYPASSRLS.
 *
 * The run is a single transaction, so a late failure would roll back anyway; checking first gives
 * one message naming every missing privilege instead of a bare permission error. Aurora's admin
 * (`rds_superuser`) is not a superuser and must pass these like any other role.
 */
export function connectingRoleProblem(
  role: ConnectingRole | undefined,
  grants?: LoginRoleGrants,
): string | null {
  if (role?.rolsuper) return null;
  if (!role) return "The connecting role could not be read from pg_roles.";

  const missing: string[] = [];
  if (!(role.serverVersionNum >= NON_SUPERUSER_MIN_SERVER_VERSION)) {
    missing.push(
      `PostgreSQL 16 or later (server_version_num is ${role.serverVersionNum}); before 16 a ` +
        "non-superuser cannot administer these roles under the rules this run checks",
    );
  }
  if (!role.rolcreaterole) missing.push("the CREATEROLE attribute");
  for (const entry of grants?.roles ?? []) {
    if (entry.exists && !entry.adminOnRole) {
      missing.push(`ADMIN OPTION on ${entry.role}, needed to reset its password`);
    }
    if (!entry.exists && !entry.adminOnParent) {
      missing.push(`ADMIN OPTION on ${entry.parent}, needed to create ${entry.role} in it`);
    }
    if (entry.bypassRls && !role.rolbypassrls) {
      missing.push(
        `the BYPASSRLS attribute, needed to clear BYPASSRLS from ${entry.role}, which still ` +
          "carries it",
      );
    }
  }
  if (grants && grants.schemasWithoutGrantOption.length > 0) {
    missing.push(
      `USAGE WITH GRANT OPTION (or ownership) on schema ${grants.schemasWithoutGrantOption.join(", ")}`,
    );
  }
  if (missing.length === 0) return null;
  return (
    `The connecting role is not a superuser and lacks: ${missing.join("; ")}. ` +
    "Connect as a superuser, or grant what is listed."
  );
}

/**
 * Reads what `connectingRoleProblem` needs. Exported for tests, which pass stand-in names so the
 * cluster-global login roles need not be dropped.
 *
 * A login role does not exist on a first run, and `pg_has_role` with a name that does not
 * resolve raises instead of answering — SQL promises no evaluation order, so guarding it with
 * `EXISTS (...) AND` does not stop the call. Each role and schema is therefore looked up first and
 * checked by oid; one that does not exist reads as absent, without a call.
 */
export async function readLoginRoleGrants(
  tx: postgres.TransactionSql,
  loginRoles: readonly (readonly [string, string])[] = loginRolePairs(),
  schemas: readonly string[] = GRANTED_SCHEMAS,
): Promise<LoginRoleGrants> {
  const roles = [];
  for (const [role, parent] of loginRoles) {
    // The parents of the *other* pairs. A login that reaches one of these holds the other side of
    // the RLS boundary as well as its own; `MEMBER`, not `USAGE`, because `SET ROLE` is enough to
    // pick those privileges up and nothing stops the application from issuing it.
    const foreignParents = [
      ...new Set(loginRoles.filter(([, other]) => other !== parent).map(([, other]) => other)),
    ];
    const [row] = await tx<
      {
        exists: boolean;
        admin_on_role: boolean;
        admin_on_parent: boolean;
        bypass_rls: boolean;
        is_super: boolean;
        can_login: boolean;
        inherits_parent: boolean;
        inherits_foreign_parent: string | null;
      }[]
    >`
      SELECT
        r.oid IS NOT NULL AS exists,
        CASE WHEN r.oid IS NULL THEN false
             ELSE pg_has_role(current_user, r.oid, 'MEMBER WITH ADMIN OPTION') END AS admin_on_role,
        CASE WHEN p.oid IS NULL THEN false
             ELSE pg_has_role(current_user, p.oid, 'MEMBER WITH ADMIN OPTION') END AS admin_on_parent,
        COALESCE(r.rolbypassrls, false) AS bypass_rls,
        COALESCE(r.rolsuper, false) AS is_super,
        COALESCE(r.rolcanlogin, false) AS can_login,
        CASE WHEN r.oid IS NULL OR p.oid IS NULL THEN false
             ELSE pg_has_role(r.oid, p.oid, 'USAGE') END AS inherits_parent,
        CASE WHEN r.oid IS NULL THEN NULL ELSE (
          SELECT f.rolname FROM pg_roles f
          WHERE f.rolname = ANY(${foreignParents}::text[])
            AND pg_has_role(r.oid, f.oid, 'MEMBER')
          ORDER BY f.rolname
          LIMIT 1
        ) END AS inherits_foreign_parent
      FROM (SELECT 1) AS one
      LEFT JOIN pg_roles r ON r.rolname = ${role}
      LEFT JOIN pg_roles p ON p.rolname = ${parent}
    `;
    roles.push({
      role,
      parent,
      exists: row!.exists,
      adminOnRole: row!.admin_on_role,
      adminOnParent: row!.admin_on_parent,
      bypassRls: row!.bypass_rls,
      isSuper: row!.is_super,
      canLogin: row!.can_login,
      inheritsParent: row!.inherits_parent,
      inheritsForeignParent: row!.inherits_foreign_parent,
    });
  }
  const lacking = await tx<{ nspname: string }[]>`
    SELECT s AS nspname
    FROM unnest(${[...schemas]}::text[]) AS s
    LEFT JOIN pg_namespace n ON n.nspname = s
    WHERE n.oid IS NULL OR NOT has_schema_privilege(current_user, n.oid, 'USAGE WITH GRANT OPTION')
  `;
  return { roles, schemasWithoutGrantOption: lacking.map((row) => row.nspname) };
}

/**
 * The settings that decide whether this run's statements reach the server log, as they are in
 * effect for the run's transaction (after its `SET LOCAL` attempts).
 */
export interface StatementLogSettings {
  readonly logStatement: string;
  /** As `current_setting` shows it ("-1", "0", "250ms", "1s"); negative means off. */
  readonly logMinDurationStatement: string;
  readonly logMinErrorStatement: string;
  /** `pgaudit.log`, or null when the extension is not loaded. */
  readonly pgauditLog: string | null;
  /** Fraction of transactions logged in full, decided when the transaction starts (PG12+). */
  readonly logTransactionSampleRate: string | null;
  /** Sampled duration logging (PG13+): threshold, and the fraction of those statements logged. */
  readonly logMinDurationSample: string | null;
  readonly logStatementSampleRate: string | null;
  /** `pg_stat_statements.track_utility`, or null when the extension is not loaded. */
  readonly pgStatStatementsTrackUtility: string | null;
  /** Settings this role was not permitted to `SET LOCAL`. */
  readonly refused: readonly string[];
}

/**
 * Whether the run may go ahead with these settings in effect, and what to warn about if so.
 *
 * The `ALTER ROLE ... PASSWORD` statements carry SCRAM verifiers. A verifier is not the
 * password, but it allows an offline guessing attack, and the worker login reads every project's
 * queues — so a run whose statements would be logged stops before changing anything. A statement is logged
 * with its text by `log_statement` ddl/mod/all (`mod` includes DDL), by any
 * `log_min_duration_statement` threshold (0 or more: a slow run is logged too), by sampled
 * duration logging (`log_min_duration_sample` 0 or more with a nonzero `log_statement_sample_rate`),
 * by `log_transaction_sample_rate` above 0 — decided when the transaction starts, so no `SET LOCAL`
 * inside it can undo it — and by pgaudit's ROLE class. Those log every run, so they stop it.
 *
 * `log_min_error_statement` below `fatal` (PostgreSQL's default is `error`) logs a statement only
 * when it fails. The password statements run last, after every other statement of the run
 * succeeded and with lock and statement timeouts off, so little is left that could fail them; and
 * even then the logged verifier belongs to a password of at least `MIN_PASSWORD_LENGTH` characters,
 * which cannot be guessed and does not log in. That residual is a warning, so an admin that may
 * not change the setting (Aurora's `rds_superuser`) can still run on a default configuration.
 * `pg_stat_statements.track_utility` is a warning too: the text goes to that view, not the log.
 */
export function statementLoggingDecision(settings: StatementLogSettings): {
  readonly blockers: readonly string[];
  readonly warnings: readonly string[];
} {
  const blockers: string[] = [];
  if (["ddl", "mod", "all"].includes(settings.logStatement)) {
    blockers.push(`log_statement = '${settings.logStatement}' logs ALTER ROLE statements`);
  }
  if (!settings.logMinDurationStatement.startsWith("-")) {
    blockers.push(
      `log_min_duration_statement = ${settings.logMinDurationStatement} logs any statement ` +
        "slower than that, with its text",
    );
  }
  if (settings.pgauditLog !== null && pgauditLogsRole(settings.pgauditLog)) {
    blockers.push(`pgaudit.log = '${settings.pgauditLog}' logs role statements`);
  }
  if (settings.logTransactionSampleRate !== null && Number(settings.logTransactionSampleRate) !== 0) {
    blockers.push(
      `log_transaction_sample_rate = ${settings.logTransactionSampleRate} may log every statement ` +
        "of this run, decided before it could be turned off",
    );
  }
  if (
    settings.logMinDurationSample !== null &&
    !settings.logMinDurationSample.startsWith("-") &&
    Number(settings.logStatementSampleRate ?? "1") !== 0
  ) {
    blockers.push(
      `log_min_duration_sample = ${settings.logMinDurationSample} with log_statement_sample_rate = ` +
        `${settings.logStatementSampleRate ?? "1"} may log any statement slower than that, with its text`,
    );
  }

  const warnings: string[] = [];
  if (!["fatal", "panic"].includes(settings.logMinErrorStatement)) {
    warnings.push(
      `log_min_error_statement = '${settings.logMinErrorStatement}': a password statement that ` +
        "failed would be logged with its text; that verifier cannot log in, and the password is " +
        `at least ${MIN_PASSWORD_LENGTH} characters`,
    );
  }
  if (settings.pgStatStatementsTrackUtility === "on") {
    warnings.push(
      "pg_stat_statements.track_utility = on: the role statements, verifiers included, may be " +
        "kept in pg_stat_statements; reset it (pg_stat_statements_reset) after the run",
    );
  }
  // Scoped to the settings the blockers checked: the warnings above are what that leaves open,
  // and this one comes first so it does not read as contradicting them.
  if (blockers.length === 0 && settings.refused.length > 0) {
    warnings.unshift(
      `Not permitted to turn off ${settings.refused.join(", ")} for this run. It went ahead ` +
        "because the server's current log_statement, log_min_duration_statement, " +
        "log_min_duration_sample, log_transaction_sample_rate and pgaudit.log values do not log " +
        "a statement that succeeds" +
        (warnings.length > 0 ? "; see the warnings below for what may still record one" : ""),
    );
  }
  return { blockers, warnings };
}

/** pgaudit classes: `role` covers CREATE/ALTER ROLE and GRANT; `-role` excludes it from `all`. */
function pgauditLogsRole(value: string): boolean {
  const classes = value.toLowerCase().split(",").map((item) => item.trim());
  if (classes.includes("role")) return true;
  return classes.includes("all") && !classes.includes("-role");
}

const LOGGING_OFF = [
  ["log_statement", "'none'"],
  ["log_min_duration_statement", "-1"],
  // A failing statement is logged with its text too, whatever the two settings above say.
  ["log_min_error_statement", "panic"],
  ["log_min_duration_sample", "-1"],
  ["pgaudit.log", "'none'"],
  ["pg_stat_statements.track_utility", "off"],
] as const;

/**
 * Runs `SET LOCAL` in a savepoint and reports a privilege refusal (42501) or a setting the server
 * does not define (42704) instead of throwing. Exported for tests.
 *
 * These settings are SUSET, and whether Aurora's `rds_superuser` may set them is not something
 * this code can verify. A refusal does not stop the run by itself: the effective values are read
 * afterwards and decide (`statementLoggingDecision`). An undefined one — `log_min_duration_sample`
 * before PostgreSQL 13, reached by a superuser, who skips the version gate — logs nothing; its read
 * (`current_setting(…, true)`) is null and counts as absent there too.
 */
export async function setLocalIfPermitted(
  tx: postgres.TransactionSql,
  name: string,
  value: string,
): Promise<"set" | "refused" | "absent"> {
  return tx
    .savepoint((sp) => sp.unsafe(`SET LOCAL ${name} = ${value}`))
    .then(() => "set" as const)
    .catch((error: unknown) => {
      const code = (error as { code?: string }).code;
      if (code === "42501") return "refused" as const;
      if (code === "42704") return "absent" as const;
      throw error;
    });
}

async function readStatementLogSettings(
  tx: postgres.TransactionSql,
  refused: readonly string[],
): Promise<StatementLogSettings> {
  const [row] = await tx<
    {
      log_statement: string;
      log_min_duration_statement: string;
      log_min_error_statement: string;
      pgaudit_log: string | null;
      log_transaction_sample_rate: string | null;
      log_min_duration_sample: string | null;
      log_statement_sample_rate: string | null;
      pgss_track_utility: string | null;
    }[]
  >`
    SELECT current_setting('log_statement') AS log_statement,
           current_setting('log_min_duration_statement') AS log_min_duration_statement,
           current_setting('log_min_error_statement') AS log_min_error_statement,
           current_setting('pgaudit.log', true) AS pgaudit_log,
           current_setting('log_transaction_sample_rate', true) AS log_transaction_sample_rate,
           current_setting('log_min_duration_sample', true) AS log_min_duration_sample,
           current_setting('log_statement_sample_rate', true) AS log_statement_sample_rate,
           current_setting('pg_stat_statements.track_utility', true) AS pgss_track_utility
  `;
  // Absent on older servers, or an empty placeholder when an extension is not loaded.
  const present = (value: string | null) => (value === "" ? null : value);
  return {
    logStatement: row!.log_statement,
    logMinDurationStatement: row!.log_min_duration_statement,
    logMinErrorStatement: row!.log_min_error_statement,
    // A placeholder from our own SET LOCAL when the extension is absent reads 'none'.
    pgauditLog: present(row!.pgaudit_log),
    logTransactionSampleRate: present(row!.log_transaction_sample_rate),
    logMinDurationSample: present(row!.log_min_duration_sample),
    logStatementSampleRate: present(row!.log_statement_sample_rate),
    pgStatStatementsTrackUtility: present(row!.pgss_track_utility),
    refused,
  };
}

export interface LoginRolesResult {
  readonly created: string[];
  /** Login roles that still carried BYPASSRLS from an earlier deploy and had it cleared. */
  readonly clearedBypassRls: string[];
  /** Safe to print: setting names and values, never a password or verifier. */
  readonly warnings: readonly string[];
}

export async function ensureLoginRoles(
  sql: postgres.Sql,
  passwords: LoginRolePasswords,
  names: LoginRoleNames = DEFAULT_LOGIN_ROLE_NAMES,
): Promise<LoginRolesResult> {
  // Before any password work, so a bad name fails on the name rather than somewhere downstream.
  const { app: appLogin, worker: workerLogin } = checkedLoginRoleNames(names);

  for (const [name, value] of [
    ["appPassword", passwords.appPassword],
    ["workerPassword", passwords.workerPassword],
  ] as const) {
    if (value.trim() === "") {
      throw new LoginRoleError(`${name} is empty`);
    }
    if (value.length < MIN_PASSWORD_LENGTH) {
      throw new LoginRoleError(
        `${name} is shorter than ${MIN_PASSWORD_LENGTH} characters. Generate one with ` +
          "`openssl rand -hex 32`",
      );
    }
  }

  // Built before touching the DB, so a refused password leaves both roles as they were.
  const pairs = loginRolePairs({ app: appLogin, worker: workerLogin });
  const plan = pairs.map(([role, parent]) => [
    role,
    parent,
    alterRolePasswordStatement(
      role,
      scramSha256Verifier(role === appLogin ? passwords.appPassword : passwords.workerPassword),
    ),
  ] as const);

  const created: string[] = [];
  const clearedBypassRls: string[] = [];
  let warnings: readonly string[] = [];

  /**
   * One transaction for the whole run. The preflight names every privilege it knows the run
   * needs, but anything it misses failing after a committed reset would leave the old DSNs dead
   * and the new ones never handed off. Role DDL is transactional, so a failure anywhere leaves
   * both roles exactly as they were. The passwords are set last (see below).
   *
   * Statement logging, failing statements included, is off for this transaction only, as defence
   * in depth: the verifier is not the password, but it would allow an offline guessing attack.
   * `SET LOCAL` reverts when the transaction ends, so other connections are untouched. A role not
   * permitted to turn it off still runs when the server's own values would not log the
   * statements, and stops before any change when they would.
   */
  await sql.begin(async (tx) => {
    const connecting = await readConnectingRole(tx);
    // Read for every connection, superuser included. What the admin may do is one question and
    // `connectingRoleProblem` short-circuits it for a superuser; what the roles themselves *are*
    // is another, and a superuser bootstrap is precisely the run where nothing else would notice
    // a login that is a superuser, cannot log in, or belongs to no parent.
    const grants = await readLoginRoleGrants(tx, pairs);
    const problem = connectingRoleProblem(connecting, grants) ?? loginRoleProblem(grants);
    if (problem) throw new LoginRoleError(problem);

    const refused: string[] = [];
    for (const [name, value] of LOGGING_OFF) {
      if ((await setLocalIfPermitted(tx, name, value)) === "refused") refused.push(name);
    }
    const logging = statementLoggingDecision(await readStatementLogSettings(tx, refused));
    if (logging.blockers.length > 0) {
      throw new LoginRoleError(
        `The role statements would be written to the server log (${logging.blockers.join("; ")}), ` +
          "and the run could not turn that off for itself. Turn these off in the server or role " +
          "configuration for the duration of the run, or run it as a role that may set them (a " +
          "superuser, or one granted SET on them); a transaction sample rate must already be 0 " +
          "when the run starts.",
      );
    }
    warnings = logging.warnings;

    for (const [role, parent] of plan) {
      const existing = await tx<{ bypass_rls: boolean }[]>`
        SELECT rolbypassrls AS bypass_rls FROM pg_roles WHERE rolname = ${role}
      `;
      if (existing.length === 0) {
        // No password yet: the role cannot log in until the statement below, in this transaction.
        // Neither login role names BYPASSRLS, so both are created NOBYPASSRLS — and naming the
        // attribute at all, even to turn it off, is what a non-superuser needs to hold it for.
        await tx.unsafe(`CREATE ROLE ${quoted(role)} LOGIN IN ROLE ${quoted(parent)}`);
        created.push(role);
      } else if (existing[0]!.bypass_rls) {
        // Left over from a deploy that created the worker login BYPASSRLS. Neither worker reaches
        // a row through that attribute: the jobs worker runs without a request actor and reads
        // through the permissive mpc_worker policies of migration 0177, and the scan worker sets
        // an actor for every statement (`withActor`) and filters on `core.actor_project_ids()`
        // itself. Both have regressions that assert `rolbypassrls` is false. Clearing it needs
        // BYPASSRLS on the connecting role, which `connectingRoleProblem` has already demanded
        // for exactly this case.
        //
        // This takes the attribute off the login, not off everything it can become: BYPASSRLS
        // binds the current role, and `SET ROLE mpc_worker` reaches a role that still has it
        // (migration 0012). What changes is what the credential does by default. Closing the
        // `SET ROLE` route means `GRANT ... WITH SET FALSE` on the membership, which the scan
        // worker's own tests use (`scanner.test.ts` sets the role deliberately), so it belongs
        // in a change of its own.
        await tx.unsafe(`ALTER ROLE ${quoted(role)} NOBYPASSRLS`);
        clearedBypassRls.push(role);
      }
    }

    await tx.unsafe(
      `GRANT USAGE ON SCHEMA ${GRANTED_SCHEMAS.join(", ")} TO ${quoted(appLogin)}, ${quoted(workerLogin)}`,
    );

    // The statements that carry verifiers come last, once everything else succeeded, and cannot
    // time out: a failing statement may be logged with its text (`log_min_error_statement`).
    // Both settings are user-settable, so no admin is refused them.
    await tx.unsafe("SET LOCAL lock_timeout = 0");
    await tx.unsafe("SET LOCAL statement_timeout = 0");
    for (const [, , setPassword] of plan) await tx.unsafe(setPassword);
  });

  return { created, clearedBypassRls, warnings };
}
