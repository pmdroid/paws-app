import { and, asc, eq, isNotNull } from "drizzle-orm";
import { type Q, type Steps } from "./db";

export type StartupFailure = { itemId: string; signature: string; at: number };
export type StartupPause = {
  repository: string;
  failures: StartupFailure[];
  line: string | null;
  since: number | null;
  probeAt: number;
  probeItemId: string | null;
};
export type PausedRepository = {
  repository: string;
  line: string;
  since: number;
  identifiers: string[];
};

export function* lockStartupPauseSteps(q: Q, repository: string): Steps<StartupPause> {
  const { startupPause: p } = q.t;
  const [row] = yield* q.all(
    q.orm
      .insert(p)
      .values({ repository })
      .onConflictDoUpdate({ target: p.repository, set: { repository } })
      .returning(),
  );
  return { ...row!, failures: row!.failures as StartupFailure[] };
}

export function* lockActiveStartupPauseSteps(
  q: Q,
  repository: string,
  lock = true,
): Steps<StartupPause | null> {
  const { startupPause: p } = q.t;
  const select = q.orm
    .select()
    .from(p)
    .where(and(eq(p.repository, repository), isNotNull(p.line)));
  const [row] = yield* q.all(lock ? select.for("update") : select);
  return row ? { ...row, failures: row.failures as StartupFailure[] } : null;
}

export function* saveStartupPauseSteps(q: Q, pause: StartupPause): Steps<void> {
  const { startupPause: p } = q.t;
  yield* q.exec(q.orm.update(p).set(pause).where(eq(p.repository, pause.repository)));
}

export function* listStartupPausesSteps(q: Q): Steps<StartupPause[]> {
  const { startupPause: p } = q.t;
  const rows = yield* q.all(q.orm.select().from(p).where(isNotNull(p.line)).orderBy(asc(p.since)));
  return rows.map((row) => ({ ...row, failures: row.failures as StartupFailure[] }));
}

export function* deleteStartupPausesSteps(
  q: Q,
  where: { repository?: string; probeItemId?: string },
): Steps<string[]> {
  const { startupPause: p } = q.t;
  const deleted = yield* q.all(
    q.orm
      .delete(p)
      .where(
        and(
          where.repository === undefined ? undefined : eq(p.repository, where.repository),
          where.probeItemId === undefined ? undefined : eq(p.probeItemId, where.probeItemId),
        ),
      )
      .returning({ repository: p.repository, line: p.line }),
  );
  return deleted.filter((row) => row.line !== null).map((row) => row.repository);
}
