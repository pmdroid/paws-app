import { postgresReason } from "../src/core/error-summary";
import { type Db, type Q, type Steps } from "../src/db";
import { sqlRows } from "./pglite";

/* Invariant: A race needs real PostgreSQL with several connections; PGlite has one. */
export const postgres = process.env.PAWS_TEST_DATABASE_URL;

type Step = { kind: string; query?: unknown; body?: (q: Q) => Steps<unknown> };
type Stop = {
  match(text: string): boolean;
  seen: PromiseWithResolvers<void>;
  go: PromiseWithResolvers<void>;
  hit: boolean;
};

const textOf = (query: unknown) => {
  const { toSQL } = query as { toSQL?: () => { sql: string } };
  return typeof toSQL === "function" ? toSQL.call(query).sql : "";
};

function* stopping(steps: Steps<unknown>, stop: Stop): Steps<unknown> {
  const walk = steps as Generator<Step, unknown, unknown>;
  let next = walk.next();
  while (!next.done) {
    const step = next.value;
    const inner = step.body;
    let value: unknown;
    try {
      value = yield (inner ? { ...step, body: (q: Q) => stopping(inner(q), stop) } : step) as never;
    } catch (error) {
      next = walk.throw(error);
      continue;
    }
    if (!inner && !stop.hit && stop.match(textOf(step.query))) {
      stop.hit = true;
      stop.seen.resolve();
      yield { kind: "exec", query: stop.go.promise } as never;
    }
    next = walk.next(value);
  }
  return next.value;
}

/* Invariant: The same store, but the first query that matches is followed by a wait until `go`. Nothing else changes. */
export function stopAfter(db: Db, match: (text: string) => boolean) {
  const stop: Stop = {
    match,
    seen: Promise.withResolvers(),
    go: Promise.withResolvers(),
    hit: false,
  };
  const wrapped: Db = {
    ...db,
    run: (body) => db.run((q) => stopping(body(q), stop) as Steps<never>),
    transaction: (body) => db.transaction((q) => stopping(body(q), stop) as Steps<never>),
  };
  return { db: wrapped, seen: stop.seen.promise, go: () => stop.go.resolve() };
}

/* Invariant: Resolves once another session of this database waits for a lock, or `over` ended. */
export async function blocked(db: Db, over: Promise<unknown>) {
  const state = { ended: false };
  const end = () => void (state.ended = true);
  void over.then(end, end);
  for (let tries = 0; tries < 500 && !state.ended; tries++) {
    const [row] = await sqlRows<{ n: number }>(
      db,
      "SELECT count(*)::int n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
    );
    if (row!.n > 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return false;
}

export const settled = async (work: Promise<unknown>) =>
  await work.then(
    (value) => ({ value }),
    (error: unknown) => ({ code: postgresReason(error), error }),
  );
