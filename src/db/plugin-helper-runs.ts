import { and, count, desc, eq, getTableColumns, gte, inArray, isNotNull, lt } from "drizzle-orm";
import type { Q, Steps } from "./db";
import type { PluginRowOwner } from "./plugin-store";
import type { pluginHelperRun } from "./schema-pg";

export type StoredHelperRun = typeof pluginHelperRun.$inferSelect;
/* Invariant: `active` is false for a run whose job is gone, such as after a restart. Nobody will end that run any more. */
export type LatestHelperRun = StoredHelperRun & { active: boolean };

/* Invariant: At most one run for each row, the newest. */
export function* latestHelperRunsSteps(
  q: Q,
  rowIds: readonly number[],
): Steps<Map<number, LatestHelperRun>> {
  if (!rowIds.length) return new Map();
  const { pluginHelperRun: h, job: j } = q.t;
  const rows = yield* q.all(
    q.orm
      .selectDistinctOn([h.rowId], { ...getTableColumns(h), job: j.status })
      .from(h)
      .leftJoin(j, eq(j.id, h.jobId))
      .where(inArray(h.rowId, [...rowIds]))
      .orderBy(h.rowId, desc(h.createdAt), desc(h.revision), desc(h.id)),
  );
  return new Map(
    rows.map(({ job, ...run }) => [
      run.rowId,
      {
        ...run,
        active:
          (run.state === "queued" || run.state === "running") &&
          (job === "pending" || job === "running"),
      },
    ]),
  );
}

export function* helperRunSteps(q: Q, id: string): Steps<StoredHelperRun | null> {
  const { pluginHelperRun: h } = q.t;
  return (yield* q.one(q.orm.select().from(h).where(eq(h.id, id)))) ?? null;
}

export function* insertHelperRunSteps(
  q: Q,
  run: PluginRowOwner &
    Pick<StoredHelperRun, "id" | "rowId" | "revision" | "createdAt"> &
    ({ jobId: number } | { reason: string }),
) {
  const started = "jobId" in run;
  yield* q.exec(
    q.orm.insert(q.t.pluginHelperRun).values({
      ...run,
      state: started ? "queued" : "stopped",
      endedAt: started ? null : run.createdAt,
    }),
  );
}

/* Invariant: False when the run was replaced, or when an earlier job already began it. */
export function* beginHelperRunSteps(q: Q, id: string, jobId: number): Steps<boolean> {
  const { pluginHelperRun: h } = q.t;
  const begun = yield* q.one(
    q.orm
      .update(h)
      .set({ state: "running" })
      .where(and(eq(h.id, id), eq(h.state, "queued"), eq(h.jobId, jobId)))
      .returning({ id: h.id }),
  );
  return begun !== undefined;
}

/* Invariant: An ended run stays as it ended, so a replaced one can't come back. */
export function* endHelperRunSteps(
  q: Q,
  id: string,
  {
    now,
    ...end
  }: { state: "done" | "stopped"; reason: string | null; tokens?: number; now: number },
): Steps<boolean> {
  const { pluginHelperRun: h } = q.t;
  const ended = yield* q.one(
    q.orm
      .update(h)
      .set({ ...end, endedAt: now })
      .where(and(eq(h.id, id), inArray(h.state, ["queued", "running"])))
      .returning({ id: h.id }),
  );
  return ended !== undefined;
}

/* Invariant: Counts only runs that got a job, so a refused start doesn't use up the day. */
export function* countHelperRunsSteps(q: Q, owner: PluginRowOwner, since: number): Steps<number> {
  const { pluginHelperRun: h } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ runs: count() })
      .from(h)
      .where(
        and(
          eq(h.workspaceId, owner.workspaceId),
          eq(h.package, owner.package),
          eq(h.plugin, owner.plugin),
          gte(h.createdAt, since),
          isNotNull(h.jobId),
        ),
      ),
  );
  return row?.runs ?? 0;
}

export function* expireHelperRunsSteps(q: Q, before: number, limit: number): Steps<number> {
  const { pluginHelperRun: h } = q.t;
  const old = q.orm.select({ id: h.id }).from(h).where(lt(h.createdAt, before)).limit(limit);
  const gone = yield* q.all(q.orm.delete(h).where(inArray(h.id, old)).returning({ id: h.id }));
  return gone.length;
}
