import { describe, expect, it } from "vitest";
import {
  alterRolePasswordStatement,
  checkedLoginRoleNames,
  checkedRoleName,
  connectingRoleProblem,
  DEFAULT_LOGIN_ROLE_NAMES,
  LoginRoleError,
  loginPasswordsFromDsns,
  loginRolePairs,
  loginRoleProblem,
  scramSha256Verifier,
  statementLoggingDecision,
} from "../src/login-roles.js";

/**
 * The SCRAM verifier and the statement that carries it, without a DB.
 *
 * The integration test proves the server accepts the verifier; these pin down that the statement
 * can never contain the password or anything that breaks out of its literal.
 */
describe("login role SCRAM verifier", () => {
  it("matches the verifier PostgreSQL itself stores", () => {
    // `CREATE ROLE ... PASSWORD 'pencil'` on PostgreSQL 17, read back from pg_authid. Same salt
    // and iteration count must give byte-identical keys.
    const fromServer =
      "SCRAM-SHA-256$4096:zhIUQi2NSjWefoCoKeVydw==" +
      "$7iA7mT8diHqzZU9IQo/tbUf27ywLC/18DyqkKGzeu3M=:xxTSJjQnH4DIUv0nPeF9L5TPVwYqxbX9rU15iDEdyG0=";
    const salt = Buffer.from("zhIUQi2NSjWefoCoKeVydw==", "base64");

    expect(scramSha256Verifier("pencil", salt, 4096)).toBe(fromServer);
  });

  it("uses a fresh salt and the server default iteration count", () => {
    const first = scramSha256Verifier("same-password");
    const second = scramSha256Verifier("same-password");

    expect(first).toMatch(/^SCRAM-SHA-256\$4096:[A-Za-z0-9+/]{22}==\$/);
    expect(first).not.toBe(second);
  });

  it("builds a statement without the password, even one full of quotes", () => {
    const awkward = "a'b\"c\\d$e";
    const statement = alterRolePasswordStatement("mpc_app_login", scramSha256Verifier(awkward));

    expect(statement).toMatch(/^ALTER ROLE "mpc_app_login" WITH PASSWORD 'SCRAM-SHA-256\$[^']+'$/);
    expect(statement).not.toContain(awkward);
  });

  it("refuses to embed anything that is not a verifier", () => {
    for (const value of ["plain-password", "SCRAM-SHA-256$4096:a'b$c:d", "md5abc"]) {
      expect(() => alterRolePasswordStatement("mpc_app_login", value)).toThrow(LoginRoleError);
    }
  });

  it("refuses non-ASCII and control characters", () => {
    // Non-ASCII goes through SASLprep on the server and clients; raw bytes here would not match.
    for (const value of ["wörker", "tab\there"]) {
      expect(() => scramSha256Verifier(value)).toThrow(LoginRoleError);
    }
  });
});

describe("login role preflight", () => {
  const admin = {
    rolsuper: false,
    rolbypassrls: true,
    rolcreaterole: true,
    serverVersionNum: 160004,
  };
  const grants = (
    overrides: {
      adminOnRole?: boolean;
      adminOnParent?: boolean;
      exists?: boolean;
      bypassRls?: boolean;
      isSuper?: boolean;
      canLogin?: boolean;
      inheritsParent?: boolean;
      inheritsForeignParent?: string | null;
    } = {},
  ) => ({
    roles: [
      {
        role: "mpc_app_login",
        parent: "mpc_app",
        exists: true,
        adminOnRole: true,
        adminOnParent: false,
        bypassRls: false,
        isSuper: false,
        canLogin: true,
        inheritsParent: true,
        inheritsForeignParent: null,
      },
      {
        role: "mpc_worker_login",
        parent: "mpc_worker",
        exists: true,
        adminOnRole: true,
        adminOnParent: false,
        bypassRls: false,
        isSuper: false,
        canLogin: true,
        inheritsParent: true,
        inheritsForeignParent: null,
        ...overrides,
      },
    ],
    schemasWithoutGrantOption: [],
  });

  it("accepts a superuser whatever else it lacks", () => {
    expect(
      connectingRoleProblem({ rolsuper: true, rolbypassrls: false, rolcreaterole: false, serverVersionNum: 150000 }),
    ).toBeNull();
  });

  it("accepts a PG16+ admin holding every privilege the run needs", () => {
    expect(connectingRoleProblem(admin, grants())).toBeNull();
    // A login role that does not exist yet needs ADMIN on its parent, not on itself.
    expect(
      connectingRoleProblem(admin, grants({ exists: false, adminOnRole: false, adminOnParent: true })),
    ).toBeNull();
  });

  // Aurora's master role is NOSUPERUSER and holds no BYPASSRLS. Neither login role is created
  // with the attribute, so wanting it was what shut the run out of a managed cluster.
  it("accepts an admin without BYPASSRLS when no login role carries it", () => {
    expect(connectingRoleProblem({ ...admin, rolbypassrls: false }, grants())).toBeNull();
    expect(
      connectingRoleProblem(
        { ...admin, rolbypassrls: false },
        grants({ exists: false, adminOnRole: false, adminOnParent: true }),
      ),
    ).toBeNull();
  });

  it.each([
    [{ serverVersionNum: 150008 }, undefined, "PostgreSQL 16 or later (server_version_num is 150008)"],
    [{ rolcreaterole: false }, undefined, "CREATEROLE"],
    [
      { rolbypassrls: false },
      { bypassRls: true },
      "BYPASSRLS attribute, needed to clear BYPASSRLS from mpc_worker_login, which still carries it",
    ],
    [{}, { adminOnRole: false }, "ADMIN OPTION on mpc_worker_login, needed to reset its password"],
    [{}, { exists: false, adminOnRole: false }, "ADMIN OPTION on mpc_worker, needed to create mpc_worker_login"],
  ] as const)("names a missing privilege: %j %j", (role, grant, expected) => {
    const problem = connectingRoleProblem({ ...admin, ...role }, grants(grant));
    expect(problem).toContain("not a superuser and lacks");
    expect(problem).toContain(expected);
  });

  it("names schemas it cannot grant USAGE on, and every missing privilege at once", () => {
    const problem = connectingRoleProblem(
      { ...admin, rolcreaterole: false },
      { ...grants(), schemasWithoutGrantOption: ["audit"] },
    );
    expect(problem).toContain("CREATEROLE");
    expect(problem).toContain("USAGE WITH GRANT OPTION (or ownership) on schema audit");
  });

  it("refuses a role it could not read", () => {
    expect(connectingRoleProblem(undefined)).toContain("could not be read");
  });
});

describe("statement logging decision", () => {
  const off = {
    logStatement: "none",
    logMinDurationStatement: "-1",
    logMinErrorStatement: "panic",
    pgauditLog: null,
    logTransactionSampleRate: "0",
    logMinDurationSample: "-1",
    logStatementSampleRate: "1",
    pgStatStatementsTrackUtility: null,
    refused: [],
  };

  it("goes ahead quietly when logging is off", () => {
    expect(statementLoggingDecision(off)).toEqual({ blockers: [], warnings: [] });
  });

  it.each([
    [{ logStatement: "ddl" }, "log_statement = 'ddl'"],
    [{ logStatement: "mod" }, "log_statement = 'mod'"],
    [{ logStatement: "all" }, "log_statement = 'all'"],
    [{ logMinDurationStatement: "0" }, "log_min_duration_statement = 0"],
    [{ logMinDurationStatement: "1s" }, "log_min_duration_statement = 1s"],
    [{ pgauditLog: "role" }, "pgaudit.log = 'role'"],
    [{ pgauditLog: "all" }, "pgaudit.log = 'all'"],
    [{ logTransactionSampleRate: "0.01" }, "log_transaction_sample_rate = 0.01"],
    [{ logMinDurationSample: "0" }, "log_min_duration_sample = 0 with log_statement_sample_rate = 1"],
    [{ logMinDurationSample: "250ms", logStatementSampleRate: "0.5" }, "log_min_duration_sample = 250ms"],
  ] as const)("stops when %j would log the role statements", (setting, expected) => {
    const decision = statementLoggingDecision({ ...off, ...setting, refused: ["log_statement"] });
    expect(decision.blockers).toEqual([expect.stringContaining(expected)]);
  });

  it("does not count pgaudit classes that leave role statements out", () => {
    for (const pgauditLog of ["none", "read, write", "ddl", "all, -role"]) {
      expect(statementLoggingDecision({ ...off, pgauditLog }).blockers).toEqual([]);
    }
  });

  it("does not count sampled duration logging whose sample rate is 0, or settings a server lacks", () => {
    expect(
      statementLoggingDecision({ ...off, logMinDurationSample: "0", logStatementSampleRate: "0" }).blockers,
    ).toEqual([]);
    expect(
      statementLoggingDecision({
        ...off,
        logTransactionSampleRate: null,
        logMinDurationSample: null,
        logStatementSampleRate: null,
      }).blockers,
    ).toEqual([]);
  });

  it("warns, without stopping, when pg_stat_statements keeps utility statements", () => {
    const decision = statementLoggingDecision({ ...off, pgStatStatementsTrackUtility: "on" });
    expect(decision.blockers).toEqual([]);
    expect(decision.warnings).toEqual([expect.stringContaining("pg_stat_statements.track_utility = on")]);
    expect(statementLoggingDecision({ ...off, pgStatStatementsTrackUtility: "off" }).warnings).toEqual([]);
  });

  it("warns, without stopping, when it could not turn logging off but nothing would log", () => {
    const decision = statementLoggingDecision({
      ...off,
      refused: ["log_statement", "log_min_duration_statement", "log_min_error_statement"],
    });
    expect(decision.blockers).toEqual([]);
    expect(decision.warnings).toEqual([
      expect.stringContaining("Not permitted to turn off log_statement, log_min_duration_statement"),
    ]);
  });

  it("does not claim nothing records the statements when another warning says something may", () => {
    const decision = statementLoggingDecision({
      ...off,
      logMinErrorStatement: "error",
      pgStatStatementsTrackUtility: "on",
      refused: ["log_min_error_statement", "pg_stat_statements.track_utility"],
    });
    expect(decision.blockers).toEqual([]);
    const [refusal, ...residual] = decision.warnings;
    expect(refusal).toContain("Not permitted to turn off log_min_error_statement, pg_stat_statements.track_utility");
    // Scoped to what was checked, and pointing at what remains.
    expect(refusal).not.toMatch(/do not log these statements/);
    expect(refusal).toContain("log_statement, log_min_duration_statement, log_min_duration_sample");
    expect(refusal).toContain("see the warnings below");
    expect(residual).toEqual([
      expect.stringContaining("log_min_error_statement = 'error'"),
      expect.stringContaining("pg_stat_statements.track_utility = on"),
    ]);
  });

  it("warns, without stopping, when a failing statement would be logged with its text", () => {
    // PostgreSQL's default is `error`. Only a failing password statement would be logged, and its
    // verifier, of a password of 32 or more characters, can neither log in nor be guessed.
    for (const level of ["debug5", "info", "notice", "warning", "error", "log"]) {
      const decision = statementLoggingDecision({ ...off, logMinErrorStatement: level });
      expect(decision.blockers).toEqual([]);
      expect(decision.warnings).toEqual([expect.stringContaining(`log_min_error_statement = '${level}'`)]);
    }
    for (const level of ["fatal", "panic"]) {
      expect(statementLoggingDecision({ ...off, logMinErrorStatement: level }).warnings).toEqual([]);
    }
  });
});

/**
 * Role names an environment supplies.
 *
 * These names used to be two module constants, so their shape was guaranteed by the type and
 * `alterRolePasswordStatement` could interpolate them without a thought. A deploy chooses them
 * now, and PostgreSQL accepts no bound parameter where an identifier goes, so the guarantee has
 * to come from a check. These pin that check down — and that the parents, which migration 0012
 * grants to, are not up for configuration.
 */
describe("login role names", () => {
  it("keeps the documented defaults", () => {
    expect(DEFAULT_LOGIN_ROLE_NAMES).toEqual({ app: "mpc_app_login", worker: "mpc_worker_login" });
  });

  it("pairs each login role with the parent its grants come from", () => {
    expect(loginRolePairs()).toEqual([
      ["mpc_app_login", "mpc_app"],
      ["mpc_worker_login", "mpc_worker"],
    ]);
    // The members change; the parents are the schema's and do not.
    expect(loginRolePairs({ app: "registry_app", worker: "registry_worker" })).toEqual([
      ["registry_app", "mpc_app"],
      ["registry_worker", "mpc_worker"],
    ]);
  });

  it("refuses anything that could break out of an identifier", () => {
    const hostile = [
      'x"; DROP ROLE mpc_app_login; --',
      "x; ALTER ROLE mpc_app_login BYPASSRLS",
      "mpc app login",
      "mpc_app_login'",
      'mpc_app_login"',
      "mpc-app-login",
      "mpc_app_login\nALTER ROLE mpc_worker_login SUPERUSER",
      "",
      "1_leading_digit",
      // Folded to lower case unquoted, so it would address a different role than it names.
      "MPC_APP_LOGIN",
      // NAMEDATALEN - 1 is 63; the server truncates past it, silently hitting another role.
      `a${"b".repeat(63)}`,
    ];
    for (const name of hostile) {
      expect(() => checkedRoleName(name, "The login role"), name).toThrow(LoginRoleError);
      expect(() => alterRolePasswordStatement(name, scramSha256Verifier("pencil")), name).toThrow(
        LoginRoleError,
      );
    }
  });

  it("accepts a plain lower-case identifier, up to the length limit", () => {
    for (const name of ["mpc_registry_prd", "_x", "a", "r2d2", `a${"b".repeat(62)}`]) {
      expect(checkedRoleName(name, "The login role")).toBe(name);
    }
  });

  it("refuses one role doing both jobs", () => {
    // The two logins inherit different parents — mpc_worker's every-project queue grants against
    // mpc_app's actor-scoped ones — and hold different passwords, so one role cannot be both.
    expect(() => checkedLoginRoleNames({ app: "same_role", worker: "same_role" })).toThrow(
      LoginRoleError,
    );
    expect(() => checkedLoginRoleNames({ app: "app_role", worker: "worker_role" })).not.toThrow();
  });

  // The run skips creation for a role that already exists, so a parent named here would be given
  // a password and reported as ready, while the DSN connecting as it is refused for being NOLOGIN.
  it("refuses a fixed parent role in either position", () => {
    for (const parent of ["mpc_app", "mpc_worker"]) {
      expect(() => checkedLoginRoleNames({ app: parent, worker: "worker_role" }), parent).toThrow(
        LoginRoleError,
      );
      expect(() => checkedLoginRoleNames({ app: "app_role", worker: parent }), parent).toThrow(
        LoginRoleError,
      );
      expect(() => loginRolePairs({ app: "app_role", worker: parent }), parent).toThrow(
        LoginRoleError,
      );
    }
  });

  it("names the configured worker role in the privilege message", () => {
    const problem = connectingRoleProblem(
      { rolsuper: false, rolbypassrls: false, rolcreaterole: true, serverVersionNum: 170000 },
      {
        roles: [
          {
            role: "registry_worker",
            parent: "mpc_worker",
            exists: true,
            adminOnRole: true,
            adminOnParent: true,
            bypassRls: true,
            isSuper: false,
            canLogin: true,
            inheritsParent: true,
            inheritsForeignParent: null,
          },
        ],
        schemasWithoutGrantOption: [],
      },
    );

    expect(problem).toContain("clear BYPASSRLS from registry_worker");
    expect(problem).not.toContain("mpc_worker_login");
  });
});

/**
 * What an existing role has to be before it is handed the deploy's credentials.
 *
 * These hold whatever the connecting role is: a superuser bootstrap is exactly the run where
 * nothing else would notice that the name points at a role the deploy cannot use.
 */
describe("existing login role shape", () => {
  const entry = (overrides: Record<string, unknown> = {}) => ({
    role: "registry_app",
    parent: "mpc_app",
    exists: true,
    adminOnRole: true,
    adminOnParent: true,
    bypassRls: false,
    isSuper: false,
    canLogin: true,
    inheritsParent: true,
    inheritsForeignParent: null,
    ...overrides,
  });
  const grants = (overrides: Record<string, unknown> = {}) => ({
    roles: [entry(overrides)],
    schemasWithoutGrantOption: [],
  });

  it("accepts an ordinary member of its parent", () => {
    expect(loginRoleProblem(grants())).toBeNull();
  });

  it("says nothing about a role this run will create", () => {
    // Nothing exists to inspect, and what the run creates is a LOGIN member by construction.
    expect(
      loginRoleProblem(grants({ exists: false, canLogin: false, inheritsParent: false })),
    ).toBeNull();
  });

  it.each([
    [{ isSuper: true }, "is a superuser"],
    [{ canLogin: false }, "is NOLOGIN, so nothing could connect as it"],
    [{ inheritsParent: false }, "does not inherit mpc_app"],
    [{ inheritsForeignParent: "mpc_worker" }, "also belongs to mpc_worker, the other login's parent"],
  ])("refuses an existing role that %j", (override, expected) => {
    const problem = loginRoleProblem(grants(override));
    expect(problem).toContain("registry_app");
    expect(problem).toContain(expected);
  });

  // The reviewer's case: a former worker login, still BYPASSRLS, named as the API's role. The
  // attribute is cleared rather than refused, so this reports no problem and the run takes it off.
  it("leaves a stale BYPASSRLS to the run that clears it", () => {
    expect(loginRoleProblem(grants({ bypassRls: true }))).toBeNull();
  });
});

describe("reserved words as role names", () => {
  // `CREATE ROLE select LOGIN` is a syntax error, so every identifier is quoted. The regex
  // forbids `"`, so quoting cannot be broken out of, and lower-case-only names mean a quoted
  // identifier addresses exactly the role the unquoted form would have folded to.
  it("accepts a reserved word and quotes it", () => {
    for (const name of ["select", "user", "table", "grant"]) {
      expect(checkedRoleName(name, "The login role")).toBe(name);
      expect(alterRolePasswordStatement(name, scramSha256Verifier("pencil"))).toContain(
        `ALTER ROLE "${name}" WITH PASSWORD `,
      );
    }
  });
});

/**
 * The passwords the deploy's login-roles step uses, read out of the DSNs the services connect
 * with (`docker/migrate-task.sh`). One source of truth: a second pair of password variables could
 * disagree with the DSNs, and the disagreement would only show up as a service that can no longer
 * authenticate after a deploy that reported success.
 */
describe("login role passwords from the service DSNs", () => {
  const APP = "a".repeat(32);
  const WORKER = "w".repeat(32);
  const dsns = (app = APP, worker = WORKER) => ({
    app: `postgres://mpc_app_login:${app}@db.internal:5432/mpc_registry?sslmode=require`,
    worker: `postgres://mpc_worker_login:${worker}@db.internal:5432/mpc_registry?sslmode=require`,
  });

  it("reads each role's password from its own DSN", () => {
    expect(loginPasswordsFromDsns(dsns())).toEqual({ appPassword: APP, workerPassword: WORKER });
  });

  // The DSN is a URL, so a password with URL-significant characters reaches it percent-encoded.
  // The role has to be given the decoded value, or it would never match what `postgres()` sends.
  it("decodes a percent-encoded password", () => {
    const encoded = `${"p".repeat(28)}%25%23%2F%40`;
    const { appPassword } = loginPasswordsFromDsns(dsns(encoded));
    expect(appPassword).toBe(`${"p".repeat(28)}%#/@`);
  });

  it("uses the configured role names", () => {
    const named = {
      app: `postgres://registry_app:${APP}@db.internal:5432/mpc_registry_prd`,
      worker: `postgres://registry_worker:${WORKER}@db.internal:5432/mpc_registry_prd`,
    };
    expect(loginPasswordsFromDsns(named, { app: "registry_app", worker: "registry_worker" }))
      .toEqual({ appPassword: APP, workerPassword: WORKER });
  });

  /**
   * The production deploy that prompted this step failed exactly here: WORKER_DATABASE_URL named
   * the database owner. Resetting that role's password would have "succeeded" while leaving the
   * worker login unmade.
   */
  it("refuses a DSN that connects as another role, without quoting it", () => {
    const wrong = {
      app: `postgres://mpc_registry_prd:${APP}@db.internal:5432/mpc_registry`,
      worker: dsns().worker,
    };
    expect(() => loginPasswordsFromDsns(wrong)).toThrow(LoginRoleError);
    expect(() => loginPasswordsFromDsns(wrong)).toThrow(
      /API_DATABASE_URL does not connect as "mpc_app_login"/,
    );
    // The supplied user is not echoed: a DSN written without the colon puts the whole credential
    // there, and this message reaches the deploy log.
    expect(() => loginPasswordsFromDsns(wrong)).not.toThrow(/mpc_registry_prd/);
  });

  /**
   * A DSN written without the colon between user and password. The URL parser reads the whole
   * thing as the username, so the mismatch message is the one place the password could escape.
   */
  it("keeps a password out of the message when it lands in the username field", () => {
    const run = () =>
      loginPasswordsFromDsns({ app: `postgres://mpc_app_login${APP}@db.internal:5432/mpc_registry`, worker: dsns().worker });
    expect(run).toThrow(LoginRoleError);
    let message = "";
    try { run(); } catch (error) { message = (error as Error).message; }
    expect(message).toContain("API_DATABASE_URL does not connect as");
    expect(message).not.toContain(APP);
  });

  it("refuses a DSN with no password at all", () => {
    const none = { app: "postgres://mpc_app_login@db.internal:5432/mpc_registry", worker: dsns().worker };
    expect(() => loginPasswordsFromDsns(none)).toThrow(/API_DATABASE_URL carries no password/);
  });

  it("refuses a DSN that is not a URL, and says how a raw % or # breaks it", () => {
    const bad = { app: dsns().app, worker: "not a url" };
    expect(() => loginPasswordsFromDsns(bad)).toThrow(/WORKER_DATABASE_URL is not a valid URL/);
    expect(() => loginPasswordsFromDsns(bad)).toThrow(/'%' as '%25'/);
  });

  // Every message reaches the deploy log, which is why none of them may quote the value they
  // were given.
  it("never puts a password in its message", () => {
    for (const broken of [
      { app: `postgres://wrong_role:${APP}@db.internal:5432/x`, worker: dsns().worker },
      { app: dsns().app, worker: `postgres://wrong_role:${WORKER}@db.internal:5432/x` },
    ]) {
      let message = "";
      try {
        loginPasswordsFromDsns(broken);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).not.toBe("");
      expect(message).not.toContain(APP);
      expect(message).not.toContain(WORKER);
    }
  });

  // The name check runs on checked names, so a parent role or one name for both is refused here
  // as everywhere else rather than quietly accepted from a DSN.
  it("still refuses an impossible pair of role names", () => {
    expect(() => loginPasswordsFromDsns(dsns(), { app: "mpc_app", worker: "mpc_worker_login" }))
      .toThrow(LoginRoleError);
  });

  /**
   * The reviewer's case, and the one the username check alone cannot catch: the login role names
   * default to the same two strings in every environment, so a DSN copied from development names
   * `mpc_app_login`, carries a long password, and would install a development credential on
   * production while the API it belongs to still connects to development.
   */
  describe("against the database this run is connected to", () => {
    const ADMIN = "postgres://postgres:admin-pw@prod.internal:5432/mpc_registry_prd?sslmode=require";
    const prod = (role: string, password: string, host = "prod.internal", port = "5432", db = "mpc_registry_prd") =>
      `postgres://${role}:${password}@${host}:${port}/${db}?sslmode=require`;
    const pair = (app: string, worker: string) => ({ app, worker });

    it("accepts DSNs addressing the same host, port and database", () => {
      expect(
        loginPasswordsFromDsns(
          pair(prod("mpc_app_login", APP), prod("mpc_worker_login", WORKER)),
          DEFAULT_LOGIN_ROLE_NAMES,
          ADMIN,
        ),
      ).toEqual({ appPassword: APP, workerPassword: WORKER });
    });

    it.each([
      ["host", prod("mpc_app_login", APP, "dev.internal"), /addresses host "dev\.internal"/],
      ["port", prod("mpc_app_login", APP, "prod.internal", "6432"), /addresses port "6432"/],
      ["database", prod("mpc_app_login", APP, "prod.internal", "5432", "mpc_registry"), /addresses database "mpc_registry"/],
    ])("refuses a DSN from somewhere else: %s", (_what, dsn, expected) => {
      const run = () => loginPasswordsFromDsns(pair(dsn, prod("mpc_worker_login", WORKER)), DEFAULT_LOGIN_ROLE_NAMES, ADMIN);
      expect(run).toThrow(LoginRoleError);
      expect(run).toThrow(expected);
      // Host, port and database are not credentials; the password still must not appear.
      let message = "";
      try { run(); } catch (error) { message = (error as Error).message; }
      expect(message).not.toContain(APP);
    });

    it("checks the worker DSN too, not only the API's", () => {
      expect(() =>
        loginPasswordsFromDsns(
          pair(prod("mpc_app_login", APP), prod("mpc_worker_login", WORKER, "stg.internal")),
          DEFAULT_LOGIN_ROLE_NAMES,
          ADMIN,
        ),
      ).toThrow(/WORKER_DATABASE_URL addresses host "stg\.internal"/);
    });

    // postgres:// omits the port when it is the default, so the same target can be written two
    // ways and both have to pass.
    it("treats an omitted port as 5432 on either side", () => {
      expect(
        loginPasswordsFromDsns(
          pair(
            `postgres://mpc_app_login:${APP}@prod.internal/mpc_registry_prd`,
            prod("mpc_worker_login", WORKER),
          ),
          DEFAULT_LOGIN_ROLE_NAMES,
          "postgres://postgres:admin-pw@prod.internal/mpc_registry_prd",
        ),
      ).toEqual({ appPassword: APP, workerPassword: WORKER });
    });

    it("compares the host without regard to case", () => {
      expect(
        loginPasswordsFromDsns(
          pair(prod("mpc_app_login", APP, "PROD.Internal"), prod("mpc_worker_login", WORKER)),
          DEFAULT_LOGIN_ROLE_NAMES,
          ADMIN,
        ),
      ).toEqual({ appPassword: APP, workerPassword: WORKER });
    });

    // A hand-run composing the DSNs itself has no admin DSN to compare against.
    it("skips the comparison when no admin DSN is given", () => {
      expect(loginPasswordsFromDsns(pair(prod("mpc_app_login", APP, "anywhere"), prod("mpc_worker_login", WORKER))))
        .toEqual({ appPassword: APP, workerPassword: WORKER });
    });
  });
});
