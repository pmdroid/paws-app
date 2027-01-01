import { and, asc, eq, exists, gt, inArray, isNotNull, isNull, lt, ne, or, sql } from "drizzle-orm";
import type { Q, Steps } from "./db";
import type { modelCall, ModelCallState } from "./schema-pg";

export type { ModelCallState };
export type EndedModelCall = Exclude<ModelCallState, "open">;
type NewModelCall = Omit<
  typeof modelCall.$inferSelect,
  "state" | "model" | "httpStatus" | "seenAt" | "endedAt"
>;

/* Invariant: The turn that a runner took keeps the key it started with. A later key never pays for it. */
export function* pinKeyRevisionSteps(q: Q, commandId: string): Steps<void> {
  const { runnerCommandAccount: c, agentAccount: a } = q.t;
  yield* q.exec(
    q.orm
      .update(c)
      .set({
        keyRevision: sql`(${q.orm
          .select({ revision: a.routeRevision })
          .from(a)
          .where(eq(a.id, c.accountId))})`,
      })
      .where(and(eq(c.commandId, commandId), isNull(c.keyRevision))),
  );
}

export function* openModelCallSteps(q: Q, call: NewModelCall): Steps<void> {
  yield* q.exec(q.orm.insert(q.t.modelCall).values({ ...call, seenAt: call.startedAt }));
}

/* Invariant: Every write asks for an open row, so a call ends once and nothing opens it again. */
const open = (q: Q, ids: readonly string[]) =>
  and(inArray(q.t.modelCall.id, [...ids]), eq(q.t.modelCall.state, "open"));

/* Invariant: False when another server closed the call. Nothing may be sent for it then. */
export function* modelCallSendsSteps(q: Q, id: string, model: string | null): Steps<boolean> {
  const { modelCall: m } = q.t;
  const rows = yield* q.all(
    q.orm
      .update(m)
      .set({ model })
      .where(open(q, [id]))
      .returning({ id: m.id }),
  );
  return rows.length === 1;
}

export function* endModelCallSteps(
  q: Q,
  input: { id: string; state: EndedModelCall; httpStatus: number | null; now: number },
): Steps<boolean> {
  const { modelCall: m } = q.t;
  const { id, state, httpStatus, now } = input;
  const rows = yield* q.all(
    q.orm
      .update(m)
      .set({ state, httpStatus, seenAt: now, endedAt: now })
      .where(open(q, [id]))
      .returning({ id: m.id }),
  );
  return rows.length === 1;
}

export function* seeModelCallsSteps(q: Q, ids: readonly string[], now: number): Steps<void> {
  if (ids.length === 0) return;
  yield* q.exec(q.orm.update(q.t.modelCall).set({ seenAt: now }).where(open(q, ids)));
}

/* Invariant: The server that held these calls is gone, so nobody knows how they ended. */
export function* closeLostModelCallsSteps(q: Q, before: number, now: number): Steps<string[]> {
  const { modelCall: m } = q.t;
  const rows = yield* q.all(
    q.orm
      .update(m)
      .set({ state: "unknown", endedAt: now })
      .where(and(eq(m.state, "open"), lt(m.seenAt, before)))
      .returning({ id: m.id }),
  );
  return rows.map(({ id }) => id);
}

/* Security: Gives the calls whose work still runs. Stop ends the model's work at once, also while the runner still
 * saves what is there, so this is stricter than the run's grant.
 */
export function* runningModelCallsSteps(
  q: Q,
  ids: readonly string[],
  now: number,
): Steps<Set<string>> {
  if (ids.length === 0) return new Set();
  const { modelCall: m, runnerWork: w, run, workItem: i, execution: e, runnerHelper: h } = q.t;
  const goesOn = inArray(e.state, ["working", "away"]);
  const runs = q.orm
    .select({ id: w.runId })
    .from(w)
    .innerJoin(run, eq(run.id, w.runId))
    .innerJoin(i, eq(i.id, run.itemId))
    .leftJoin(e, eq(e.id, w.executionId))
    .where(
      and(
        eq(w.commandId, m.commandId),
        eq(w.runId, m.runId),
        eq(w.generation, m.generation),
        isNull(w.endedAt),
        inArray(run.status, ["provisioning", "active"]),
        eq(i.cancelRequested, 0),
        inArray(i.state, ["running", "verifying", "awaiting_input"]),
        or(isNull(w.executionId), goesOn),
      ),
    );
  const helps = q.orm
    .select({ id: h.id })
    .from(h)
    .leftJoin(e, eq(e.id, h.executionId))
    .where(
      and(
        eq(h.id, m.commandId),
        isNull(h.endedAt),
        gt(h.expiresAt, now),
        or(isNull(h.executionId), goesOn),
      ),
    );
  const rows = yield* q.all(
    q.orm
      .select({ id: m.id })
      .from(m)
      .where(
        and(
          open(q, ids),
          or(and(isNotNull(m.runId), exists(runs)), and(isNull(m.runId), exists(helps))),
        ),
      ),
  );
  return new Set(rows.map(({ id }) => id));
}

export function* pruneModelCallsSteps(q: Q, cutoff: number, limit: number): Steps<number> {
  const { modelCall: m } = q.t;
  const old = q.orm
    .select({ id: m.id })
    .from(m)
    .where(and(lt(m.startedAt, cutoff), ne(m.state, "open")))
    .orderBy(asc(m.startedAt))
    .limit(limit);
  const rows = yield* q.all(q.orm.delete(m).where(inArray(m.id, old)).returning({ id: m.id }));
  return rows.length;
}
