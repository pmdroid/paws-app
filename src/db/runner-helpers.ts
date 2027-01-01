import { and, asc, eq, gt, inArray, isNull, lt, sql, type SQL } from "drizzle-orm";
import { pinKeyRevisionSteps } from "./model-calls";
import { type Q, type Steps } from "./db";
import { jsonFromText, jsonText } from "./json-text";

export type RunnerHelperRow = {
  runnerId: string;
  workspaceId: string;
  runnerFence: number;
  executionId: string | null;
  envelope: string;
  endedAt: number | null;
  result: string | null;
};

export function* runnerHelperRowSteps(q: Q, id: string): Steps<RunnerHelperRow | null> {
  const { runnerHelper: helper } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        runnerId: helper.runnerId,
        workspaceId: helper.workspaceId,
        runnerFence: helper.runnerFence,
        executionId: helper.executionId,
        envelope: jsonText(helper.envelope),
        endedAt: helper.endedAt,
        result: jsonText(helper.result) as SQL<string | null>,
      })
      .from(helper)
      .where(eq(helper.id, id)),
  );
  return row ?? null;
}

type NewRunnerHelper = {
  id: string;
  runnerId: string;
  workspaceId: string;
  sessionId: string | null;
  sessionGeneration: number | null;
  executionId?: string;
  runnerFence: number;
  envelope: string;
  expiresAt: number;
  purpose: string;
};

export function* insertRunnerHelperSteps(q: Q, row: NewRunnerHelper) {
  yield* q.exec(
    q.orm.insert(q.t.runnerHelper).values({ ...row, envelope: jsonFromText(row.envelope) }),
  );
}

export function* unacknowledgedRunnerHelpersSteps(
  q: Q,
  runnerId: string,
  at: number,
): Steps<string[]> {
  const { runnerHelper: helper } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ id: helper.id })
      .from(helper)
      .where(
        and(
          eq(helper.runnerId, runnerId),
          isNull(helper.acknowledgedAt),
          isNull(helper.endedAt),
          gt(helper.expiresAt, at),
        ),
      )
      .orderBy(asc(helper.id)),
  );
  return rows.map((row) => row.id);
}

export function* acknowledgeRunnerHelperSteps(q: Q, id: string, at: number) {
  const { runnerHelper: helper } = q.t;
  yield* q.exec(
    q.orm
      .update(helper)
      .set({ acknowledgedAt: sql`COALESCE(${helper.acknowledgedAt}, ${at})` })
      .where(eq(helper.id, id)),
  );
  yield* pinKeyRevisionSteps(q, id);
}

export function* runnerHelperResultMatchesSteps(q: Q, id: string, payload: string): Steps<boolean> {
  const { runnerHelper: helper } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: helper.id })
      .from(helper)
      .where(and(eq(helper.id, id), eq(helper.result, jsonFromText(payload)))),
  );
  return row !== undefined;
}

export function* storeRunnerHelperResultSteps(q: Q, id: string, payload: string) {
  const { runnerHelper: helper } = q.t;
  const row = yield* q.one(
    q.orm
      .update(helper)
      .set({ result: jsonFromText(payload) })
      .where(and(eq(helper.id, id), isNull(helper.result)))
      .returning({ id: helper.id }),
  );
  return row !== undefined;
}

export function* endRunnerHelperSteps(q: Q, id: string, at: number) {
  const { runnerHelper: helper } = q.t;
  yield* q.exec(
    q.orm
      .update(helper)
      .set({ endedAt: sql`COALESCE(${helper.endedAt}, ${at})` })
      .where(eq(helper.id, id)),
  );
}

export function* endExecutionHelperSteps(q: Q, executionId: string, at: number) {
  const { runnerHelper: helper } = q.t;
  yield* q.exec(
    q.orm
      .update(helper)
      .set({ endedAt: at })
      .where(and(eq(helper.executionId, executionId), isNull(helper.endedAt))),
  );
}

export function* pruneEndedRunnerHelpersSteps(q: Q, cutoff: number, limit: number): Steps<number> {
  const { runnerHelper: h } = q.t;
  const prunable = q.orm
    .select({ id: h.id })
    .from(h)
    .where(and(lt(h.endedAt, cutoff), lt(h.expiresAt, cutoff)))
    .limit(limit);
  const deleted = yield* q.all(
    q.orm.delete(h).where(inArray(h.id, prunable)).returning({ id: h.id }),
  );
  return deleted.length;
}
