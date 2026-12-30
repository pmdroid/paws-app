import { closeoutWaitSteps } from "./closeout-waits";
import { and, asc, eq, isNotNull, sql } from "drizzle-orm";
import { JOB_KIND } from "../core";
import { type Q, type Steps } from "./db";
import { jsonField } from "./json-text";
import type { StartupFailure } from "./startup-pause";

export type CheckHold = {
  repository: string;
  checkId: string;
  failures: StartupFailure[];
  line: string | null;
  context: string | null;
  probeAt: number;
  probeJobId: number | null;
};

export function checkHoldKey(repository: string, checkId: string): string {
  return `${repository}\n${checkId}`;
}

export function* lockCheckHoldSteps(q: Q, repository: string, checkId: string) {
  const { closeoutCheckHold: h } = q.t;
  const [row] = yield* q.all(
    q.orm
      .insert(h)
      .values({ repository, checkId })
      .onConflictDoUpdate({ target: [h.repository, h.checkId], set: { repository } })
      .returning(),
  );
  return { ...row!, failures: row!.failures as StartupFailure[] } satisfies CheckHold;
}

export function* listCheckHoldsSteps(q: Q, repository?: string): Steps<CheckHold[]> {
  const { closeoutCheckHold: h } = q.t;
  const rows = yield* q.all(
    q.orm
      .select()
      .from(h)
      .where(
        and(isNotNull(h.line), repository === undefined ? undefined : eq(h.repository, repository)),
      )
      .orderBy(asc(h.repository), asc(h.checkId))
      .for("update"),
  );
  return rows.map((row) => ({ ...row, failures: row.failures as StartupFailure[] }));
}

export function* saveCheckHoldSteps(q: Q, hold: CheckHold): Steps<void> {
  const { closeoutCheckHold: h } = q.t;
  yield* q.exec(
    q.orm
      .update(h)
      .set(hold)
      .where(and(eq(h.repository, hold.repository), eq(h.checkId, hold.checkId))),
  );
}

export function* deleteCheckHoldSteps(q: Q, hold: Pick<CheckHold, "repository" | "checkId">) {
  const { closeoutCheckHold: h } = q.t;
  yield* q.exec(
    q.orm.delete(h).where(and(eq(h.repository, hold.repository), eq(h.checkId, hold.checkId))),
  );
}

export function* runnerVersionsSteps(q: Q) {
  const { runnerHostStatus: r } = q.t;
  return yield* q.all(
    q.orm
      .select({ id: r.runnerId, version: r.runnerVersion })
      .from(r)
      .where(isNotNull(r.runnerVersion))
      .orderBy(asc(r.runnerId)),
  );
}

export function* releaseCheckHoldJobsSteps(q: Q, key: string, now: number): Steps<number> {
  const { job } = q.t;
  const rows = yield* q.all(
    q.orm
      .update(job)
      .set({ runAt: now, payload: sql`${job.payload} - 'checkHold'` })
      .where(
        and(
          eq(job.queue, JOB_KIND.reverify),
          eq(job.status, "pending"),
          eq(jsonField(job.payload, "checkHold"), key),
        ),
      )
      .returning({ itemId: jsonField(job.payload, "itemId") }),
  );
  for (const row of rows)
    if (row.itemId) yield* closeoutWaitSteps(q, row.itemId, null, now, "check");
  return rows.length;
}
