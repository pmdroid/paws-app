import { getTableName } from "drizzle-orm";
import { TEST_VMS } from "./vm-providers";
import { TEST_AGENTS, TEST_SIGN_INS } from "./agent-facts";
import { TEST_INFERENCE } from "./inference-catalogue";
import type { PgTable } from "drizzle-orm/pg-core";
import { openPostgres, postgresDb, type Db, type Q, type Steps } from "../src/db";

export type FaultPlan = {
  match: string | PgTable;
  nth?: number;
  fail?: Error | "connection";
};

export function droppedConnection(): Error {
  return Object.assign(new Error("Connection closed"), { code: "ERR_POSTGRES_CONNECTION_CLOSED" });
}

function sqlText(query: unknown): string {
  const toSQL = (query as { toSQL?: () => { sql: string } }).toSQL;
  return typeof toSQL === "function" ? toSQL.call(query).sql : "";
}

export function faultyStore(store: Db, plan: FaultPlan): Db & { readonly matched: number } {
  const fragment = typeof plan.match === "string" ? plan.match : `"${getTableName(plan.match)}"`;
  const nth = plan.nth ?? 1;
  let matched = 0;
  const intercept = <R>(query: PromiseLike<R>): PromiseLike<R> => {
    if (!sqlText(query).includes(fragment)) return query;
    matched += 1;
    if (matched !== nth) return query;
    const error =
      plan.fail === undefined || plan.fail === "connection" ? droppedConnection() : plan.fail;
    return { then: (_resolve, reject) => Promise.reject(error).then(undefined, reject) };
  };
  const wrap =
    <T>(body: (q: Q) => Steps<T>) =>
    (q: Q): Steps<T> => {
      const { all, one, exec, transaction } = q;
      return body(
        Object.assign(q, {
          all: <R>(query: PromiseLike<R[]>) => all.call(q, intercept(query)),
          one: <R>(query: PromiseLike<R[]>) => one.call(q, intercept(query)),
          exec: (query: PromiseLike<unknown>) => exec.call(q, intercept(query)),
          transaction: <I>(inner: (q: Q) => Steps<I>) => transaction.call(q, wrap(inner)),
        }),
      );
    };
  return {
    orm: store.orm,
    run: (body) => store.run(wrap(body)),
    transaction: (body) => store.transaction(wrap(body)),
    get matched() {
      return matched;
    },
  };
}

export function secondConnection(url: string): { db: Db; close(): Promise<void> } {
  if (!process.env.PAWS_TEST_DATABASE_URL)
    throw new Error("secondConnection needs PAWS_TEST_DATABASE_URL");
  const pg = openPostgres(url);
  return {
    db: postgresDb(pg, TEST_AGENTS, TEST_VMS, TEST_SIGN_INS, undefined, TEST_INFERENCE),
    close: () => pg.$client.close(),
  };
}
