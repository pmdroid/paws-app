import { and, asc, eq, lt, lte } from "drizzle-orm";
import { type Q, type Steps } from "./db";

export type StartupPause = {
  repository: string;
  line: string;
  since: number;
  probeAt: number;
};
export type PausedRepository = Pick<StartupPause, "repository" | "line" | "since"> & {
  identifiers: string[];
};

export function* listStartupPausesSteps(q: Q): Steps<StartupPause[]> {
  const { startupPause } = q.t;
  return yield* q.all(q.orm.select().from(startupPause).orderBy(asc(startupPause.since)));
}

export function* saveStartupPauseSteps(q: Q, pause: StartupPause): Steps<void> {
  yield* q.exec(
    q.orm
      .insert(q.t.startupPause)
      .values(pause)
      .onConflictDoUpdate({ target: q.t.startupPause.repository, set: pause }),
  );
}

export function* deleteStartupPausesSteps(q: Q, repository?: string): Steps<string[]> {
  const { startupPause: p, startupFailure: f } = q.t;
  const only = (column: typeof p.repository | typeof f.repository) =>
    repository === undefined ? undefined : eq(column, repository);
  yield* q.exec(q.orm.delete(f).where(only(f.repository)));
  const deleted = yield* q.all(
    q.orm.delete(p).where(only(p.repository)).returning({ repository: p.repository }),
  );
  return deleted.map((row) => row.repository);
}

export function* claimStartupProbeSteps(
  q: Q,
  input: { repository: string; now: number; next: number },
): Steps<StartupPause | null> {
  const { startupPause: p } = q.t;
  const [pause] = yield* q.all(q.orm.select().from(p).where(eq(p.repository, input.repository)));
  if (!pause) return null;
  const claimed = yield* q.all(
    q.orm
      .update(p)
      .set({ probeAt: input.next })
      .where(and(eq(p.repository, input.repository), lte(p.probeAt, input.now)))
      .returning({ repository: p.repository }),
  );
  return claimed.length ? null : pause;
}

export function* recordStartupFailureSteps(
  q: Q,
  input: { repository: string; signature: string; itemId: string; at: number; since: number },
): Steps<number> {
  const { startupFailure: f } = q.t;
  const { since, ...row } = input;
  yield* q.exec(q.orm.delete(f).where(lt(f.at, since)));
  yield* q.exec(
    q.orm
      .insert(f)
      .values(row)
      .onConflictDoUpdate({ target: [f.repository, f.signature, f.itemId], set: { at: row.at } }),
  );
  const items = yield* q.all(
    q.orm
      .select({ itemId: f.itemId })
      .from(f)
      .where(and(eq(f.repository, row.repository), eq(f.signature, row.signature))),
  );
  return items.length;
}

export function* pausedRepositoriesSteps(q: Q): Steps<PausedRepository[]> {
  const { itemHold, workItem, workItemRepository: r } = q.t;
  const pauses = yield* listStartupPausesSteps(q);
  if (!pauses.length) return [];
  const held = yield* q.all(
    q.orm
      .select({ owner: r.owner, repo: r.repo, identifier: workItem.linearIdentifier })
      .from(itemHold)
      .innerJoin(workItem, eq(workItem.id, itemHold.itemId))
      .innerJoin(r, eq(r.itemId, itemHold.itemId))
      .where(and(eq(itemHold.reason, "paused"), eq(workItem.state, "queued")))
      .orderBy(asc(workItem.createdAt), asc(workItem.linearIdentifier)),
  );
  return pauses.map(({ repository, line, since }) => ({
    repository,
    line,
    since,
    identifiers: held
      .filter((row) => `${row.owner}/${row.repo}`.toLowerCase() === repository)
      .map((row) => row.identifier),
  }));
}
