import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Q, Steps } from "./db";
import { workflowStepSaid, type FixedWords, type StepWords } from "./schema-pg";
import { storedRow } from "./stored-row";

export type { FixedWords, StepWords } from "./schema-pg";
export type WorkflowSaid = StepWords & {
  facts: Readonly<Record<string, string | number>>;
  until: number | null;
};

/* Security: Called after `holdExecutionSteps` in the same transaction, so only whoever works on the execution now can say
 * something. False when the run went on without it.
 */
export function* sayWorkflowStepSteps(
  q: Q,
  at: Readonly<{ run: string; step: string; execution: string }>,
  said: WorkflowSaid,
  now: number,
): Steps<boolean> {
  const { workflowStep: s, workflowStepSaid: t } = q.t;
  const here = yield* q.one(
    q.orm
      .select({ name: s.name })
      .from(s)
      .where(and(eq(s.runId, at.run), eq(s.name, at.step), eq(s.executionId, at.execution))),
  );
  if (!here) return false;
  const row = { ...said, executionId: at.execution, saidAt: now };
  yield* q.exec(
    q.orm
      .insert(t)
      .values({ ...row, runId: at.run, step: at.step, since: now })
      .onConflictDoUpdate({
        target: [t.runId, t.step],
        set: {
          ...row,
          since: sql`case when ${t.executionId} = ${at.execution} and ${t.state} = ${said.state}
            then ${t.since} else ${now} end`,
        },
      }),
  );
  return true;
}

/* Invariant: A new try begins again, also under the same ID, so nothing of the last one may stand beside it. */
export function* forgetSaidSteps(q: Q, execution: string): Steps<void> {
  const { workflowStepSaid: t } = q.t;
  yield* q.exec(q.orm.delete(t).where(eq(t.executionId, execution)));
}

export type WorkflowStepWords = Readonly<{
  title: string | null;
  says: (WorkflowSaid & { since: number | null; saidAt: number | null }) | null;
}>;
const fixedWords = (words: StepWords | null | undefined) =>
  words ? { ...words, facts: {}, until: null, since: null, saidAt: null } : null;

type Shown = Readonly<Partial<Record<WorkflowSaid["means"], readonly string[]>>>;
const SHOWN: Shown = {
  ...{ working: ["running"], waiting: ["running"], result: ["done"] },
  problem: ["failed", "unclear"],
};

/* Invariant: What may be shown of a step's words now, by run and step. What it said itself counts only for its current
 * execution: a result once the step is done, a problem once it failed, and everything else while it works. One query for
 * any number of runs, and no plugin.
 */
export function* workflowWordsSteps(
  q: Q,
  runs: readonly string[],
): Steps<Map<string, Map<string, WorkflowStepWords>>> {
  const found = new Map<string, Map<string, WorkflowStepWords>>(
    runs.map((run) => [run, new Map()]),
  );
  if (!runs.length) return found;
  const { workflowStep: s, workflowStepSaid: t } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        ...{ run: s.runId, name: s.name, state: s.state, title: s.title, fixed: s.words },
        said: t,
      })
      .from(s)
      .leftJoin(t, and(eq(t.runId, s.runId), eq(t.step, s.name), eq(t.executionId, s.executionId)))
      .where(inArray(s.runId, [...runs])),
  );
  for (const { run, name, state, title, fixed, said } of rows) {
    let says: WorkflowStepWords["says"] = null;
    if (said && SHOWN[said.means]?.includes(state)) {
      const row = storedRow(workflowStepSaid, said, `${run} ${name}`);
      const { runId: _run, step: _step, executionId: _execution, ...rest } = row;
      says = rest;
    } else if (state === "running" || state === "asking") says = fixedWords(fixed?.[state]);
    found.get(run)!.set(name, { title, says });
  }
  return found;
}

export function* unnamedWorkflowStepsSteps(q: Q, run: string): Steps<string[]> {
  const { workflowStep: s } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ name: s.name })
      .from(s)
      .where(and(eq(s.runId, run), isNull(s.title))),
  );
  return rows.map(({ name }) => name);
}

/* Invariant: Called with the lock of the run. It is no change of the run, so its revision stays. */
export function* nameWorkflowStepSteps(
  q: Q,
  run: string,
  name: string,
  named: Readonly<{ title: string; words: FixedWords }>,
): Steps<void> {
  const { workflowStep: s } = q.t;
  yield* q.exec(
    q.orm
      .update(s)
      .set(named)
      .where(and(eq(s.runId, run), eq(s.name, name))),
  );
}
