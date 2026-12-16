import type { FastifyReply, FastifyRequest } from "fastify";
import type postgres from "postgres";
import { AppError } from "../errors.js";

export type ReportBudget = { end: number; signal: AbortSignal };
const budgets = new WeakMap<FastifyRequest, ReportBudget>();

export function contention() {
  return new AppError("CONCURRENT_REQUEST", "Report inputs are busy. Retry with the same key.", 409, true);
}

// Route-level onRequest runs before preParsing authenticates the caller. Leave time in
// the workflow's 10s HTTP window for rollback, expiry classification and transit.
export async function startReportBudget(request: FastifyRequest, reply: FastifyReply) {
  const remaining = Math.floor(8500 - reply.elapsedTime);
  if (remaining <= 0) throw contention();
  budgets.set(request, { end: performance.now() + remaining, signal: AbortSignal.timeout(remaining) });
}

export function reportBudget(request: FastifyRequest) {
  const budget = budgets.get(request);
  if (!budget || budget.signal.aborted || performance.now() >= budget.end) throw contention();
  return budget;
}

// Postgres.js cancels a queued transaction separately from queries on its connection.
// Keep tagged SQL fragments lazy and preserve the original transaction's JSON helpers.
function boundedQueries<T extends postgres.Sql | postgres.TransactionSql>(sql: T, signal: AbortSignal): T {
  return new Proxy(sql, {
    apply(target, self, args) {
      const query = Reflect.apply(target, self, args);
      return typeof query.signal === "function" ? query.signal(signal) : query;
    },
  });
}

// withActor uses callback-style begin. Authentication also issues standalone tagged
// statements (token/session last-use updates and role resolution). Run each in its own
// short transaction so its row locks and settings end before the next operation.
export function reportDatabase(sql: postgres.Sql, signal: AbortSignal, authentication = false): postgres.Sql {
  const begin = <T>(work: (tx: postgres.TransactionSql) => Promise<T>) =>
    sql.begin(async raw => {
      const tx = boundedQueries(raw, signal);
      if (authentication) await tx`SET LOCAL lock_timeout = '1500ms'`;
      return work(tx);
    }).signal(signal);

  return new Proxy(sql, {
    apply(_target, self, args) {
      return begin(tx => Reflect.apply(tx, self, args));
    },
    get(target, key, receiver) {
      return key === "begin" ? begin : Reflect.get(target, key, receiver);
    },
  });
}

export function sessionDatabase(request: FastifyRequest, sql: postgres.Sql) {
  const budget = budgets.get(request);
  return budget ? reportDatabase(sql, budget.signal, true) : sql;
}

export function reportTimeout(request: FastifyRequest, error: unknown) {
  const budget = budgets.get(request);
  const code = (error as {code?: string})?.code;
  return budget && (code === "55P03" || (code === "57014" && budget.signal.aborted));
}
