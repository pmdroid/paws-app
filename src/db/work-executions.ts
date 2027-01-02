import { isAt } from "../core";
import { and, asc, eq, exists, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import type { Q, Steps } from "./db";
import {
  cancelExecutionSteps,
  executionSteps,
  isOpenExecution,
  lockExecutionSteps,
  newestExecutionSteps,
  rejectResultSteps,
  retryExecutionSteps,
  startExecutionSteps,
  stopExecutionSteps,
  type Execution,
} from "./executions";
import { getItemCandidateSteps } from "./item-candidate";
import { getWorkItemSteps, type WorkItemRecord } from "./items";
import { itemOwnerScopeRowSteps } from "./runner-eligibility";
import { RUNNER_EXECUTION, runExecutionSteps } from "./runner-executions";
import type { workExecution } from "./schema-pg";
import { linkStepSteps } from "./work-place";
import { itemWorkRunSteps } from "./turn-executions";

export type WorkExecution = typeof workExecution.$inferSelect;

export type WorkAsk = Omit<WorkExecution, "executionId" | "dropped"> & {
  /* Invariant: Names who asks, for which commit and what, such as `check:<item>:<check>:<hash>:<position>`. */
  key: string;
  input: unknown;
  allowedBy: string | null;
  limitMs: number;
};

/* Why: A script that runs again must ask the same as before, or its saved results belong to other questions. */
export class WorkAskChanged extends Error {
  constructor(key: string) {
    super(`The check asked for another command than before at ${key.split(":").at(-1)}.`);
  }
}

/* Invariant: The same question gives the execution that runs or that has a usable result. One that failed or was
 * stopped, or whose result was rejected, is asked again with the next number. It locks the item, so two that ask at once
 * get the same.
 */
export function* askWorkSteps(q: Q, ask: WorkAsk, now: number): Steps<string> {
  const { key, input, allowedBy, limitMs, ...work } = ask;
  yield* getWorkItemSteps(q, work.itemId, true);
  const scope = yield* itemOwnerScopeRowSteps(q, work.itemId);
  if (!scope?.workspaceId) throw new Error("This work belongs to no workspace.");
  const last = yield* newestExecutionSteps(q, scope.workspaceId, key);
  if (last && answers(last)) {
    if (!Bun.deepEquals(last.input, JSON.parse(JSON.stringify(input))))
      throw new WorkAskChanged(key);
    return last.id;
  }
  const id = last
    ? yield* retryExecutionSteps(q, last.id, allowedBy, now, input)
    : yield* startExecutionSteps(
        q,
        {
          workspaceId: scope.workspaceId,
          team: scope.teamId,
          kind: RUNNER_EXECUTION,
          ...{ key, input, allowedBy, limitMs },
          changes: false,
        },
        now,
      );
  yield* q.exec(q.orm.insert(q.t.workExecution).values({ ...work, executionId: id }));
  yield* linkStepSteps(q, work.itemId, "closeout", id);
  return id;
}

const answers = ({ state, reason }: Pick<Execution, "state" | "reason">) =>
  isOpenExecution(state) || (state === "done" && reason === null);

/* Invariant: A result that nobody could use is a failure too, and keeps why. */
export const isFailedAsk = (ask: Pick<Execution, "state" | "reason">) =>
  !answers(ask) && ask.state !== "cancelled";

/* Invariant: The answer that is there or on its way, or null. A failure is one too, until whoever asked drops it or the
 * work is checked again, so a check that starts over sees the failure and doesn't ask for ever.
 */
export function* workAskedSteps(q: Q, itemId: string, key: string): Steps<Execution | null> {
  const scope = yield* itemOwnerScopeRowSteps(q, itemId);
  const last = scope?.workspaceId ? yield* newestExecutionSteps(q, scope.workspaceId, key) : null;
  if (!last || answers(last)) return last;
  if (!isFailedAsk(last)) return null;
  return (yield* workExecutionSteps(q, last.id))?.dropped === false ? last : null;
}

/* Invariant: In the transaction that asks to check the work again. What failed until then is asked again, whichever clock
 * wrote its end.
 */
export function* dropFailedAsksSteps(q: Q, itemId: string): Steps<void> {
  const { execution: e, workExecution: w } = q.t;
  const failed = q.orm
    .select({ id: e.id })
    .from(e)
    .where(
      and(
        ...[eq(e.id, w.executionId), isNotNull(e.endedAt), ne(e.state, "cancelled")],
        or(ne(e.state, "done"), isNotNull(e.reason)),
      ),
    );
  yield* q.exec(
    q.orm
      .update(w)
      .set({ dropped: true })
      .where(
        and(eq(w.itemId, itemId), eq(w.dropped, false), ne(w.purpose, "implement"), exists(failed)),
      ),
  );
}

export function* workExecutionSteps(q: Q, executionId: string): Steps<WorkExecution | null> {
  const { workExecution: w } = q.t;
  return (yield* q.one(q.orm.select().from(w).where(eq(w.executionId, executionId)))) ?? null;
}

export type ItemCommand = {
  itemId: string;
  purpose: "check" | "review";
  /* Invariant: The policy's name of the check or the review. The repository's own checks share one command, so it is null. */
  check: string | null;
  /* Invariant: The same for all commands of one round of a review. */
  round: string;
  head: string | null;
  policyDigest: string | null;
  runId: string;
  generation: number;
  commandId: string;
  runner: string;
  agent: string;
  startedAt: number;
  open: boolean;
};

/* Invariant: What runners do for the Closeout of these items: every review, and the check that runs now. Oldest first. */
export function* itemCommandsSteps(q: Q, itemIds: readonly string[]): Steps<ItemCommand[]> {
  if (!itemIds.length) return [];
  const { execution: e, workExecution: w, runnerWork: r, runner, run } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        key: e.key,
        itemId: w.itemId,
        purpose: w.purpose,
        head: w.head,
        policyDigest: w.policyDigest,
        runId: r.runId,
        generation: r.generation,
        commandId: r.commandId,
        endedAt: r.endedAt,
        runner: runner.name,
        agent: run.agent,
        startedAt: run.createdAt,
      })
      .from(w)
      .innerJoin(e, eq(e.id, w.executionId))
      .innerJoin(r, eq(r.executionId, w.executionId))
      .innerJoin(runner, eq(runner.id, r.runnerId))
      .innerJoin(run, eq(run.id, r.runId))
      .where(
        and(
          inArray(w.itemId, [...itemIds]),
          ne(w.purpose, "implement"),
          or(eq(w.purpose, "review"), isNull(r.endedAt)),
        ),
      )
      .orderBy(asc(run.createdAt), asc(run.id)),
  );
  return rows.map(({ key, purpose, endedAt, ...row }) => {
    const [kind, ...names] = key.replace(`:${row.itemId}:`, ":").split(":");
    return {
      ...row,
      purpose: purpose === "review" ? "review" : "check",
      check: kind === "review" ? names[1]! : kind === "check" ? names[0]! : null,
      round: key.slice(0, key.lastIndexOf(":")),
      open: endedAt === null,
    };
  });
}

/* Security: What an execution may do ends with it, with the item, and as soon as its commit is no longer the item's
 * candidate. The workspace, repository, runner and lease are checked by the one who asks.
 */
function* workExecutionStandsSteps(
  q: Q,
  executionId: string,
  item: Pick<WorkItemRecord, "id" | "cancelRequested" | "state">,
): Steps<boolean> {
  const work = yield* workExecutionSteps(q, executionId);
  if (work?.itemId !== item.id || item.cancelRequested || isAt(item, "cancelled")) return false;
  const execution = yield* executionSteps(q, executionId);
  if (!execution || !isOpenExecution(execution.state)) return false;
  return (yield* getItemCandidateSteps(q, item.id))?.sha === work.head;
}

/* Security: The open turn of the item's agent has the right to work on it by itself. It ends as soon as another run
 * takes the item. A turn that is over may still hand in what it did while no other run has the item, and so may work
 * without an execution.
 */
export function* runHoldsItemSteps(
  q: Q,
  item: WorkItemRecord,
  runId: string,
  executionId: string | null,
): Steps<boolean> {
  if (executionId === null) return (yield* itemWorkRunSteps(q, item)) === runId;
  const work = yield* workExecutionSteps(q, executionId);
  if (work?.purpose !== "implement") return yield* workExecutionStandsSteps(q, executionId, item);
  return work.itemId === item.id && (yield* itemWorkRunSteps(q, item)) === runId;
}

/* Why: Two commands of one work share a checkout, so they never run at the same time. */
export function* itemHasCommandAwaySteps(q: Q, itemId: string): Steps<boolean> {
  const { execution: e, workExecution: w } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: e.id })
      .from(e)
      .innerJoin(w, eq(w.executionId, e.id))
      .where(and(eq(w.itemId, itemId), inArray(e.state, ["away", "stopping"])))
      .limit(1),
  );
  return row !== undefined;
}

/* Invariant: Whoever changes the runner's row of an execution takes these locks first, the item before the execution. */
export function* lockRunExecutionSteps(q: Q, runId: string): Steps<string | null> {
  const executionId = yield* runExecutionSteps(q, runId);
  if (executionId === null) return null;
  const work = yield* workExecutionSteps(q, executionId);
  if (work) yield* getWorkItemSteps(q, work.itemId, true);
  yield* lockExecutionSteps(q, executionId);
  return executionId;
}

/* Invariant: Everywhere an item is stopped, cancelled or gets another commit, this ends what runs for it. It locks the
 * item first, so nothing can start in between. A runner that has the command gets a cancel, and its slot stays taken
 * until it confirms. The turn of an agent saves its work before that.
 */
export function* cancelItemExecutionsSteps(
  q: Q,
  itemId: string,
  reason: string,
  now: number,
  exceptHead?: string,
): Steps<string[]> {
  const { execution: e, workExecution: w } = q.t;
  const open = q.orm
    .select({ id: e.id })
    .from(e)
    .innerJoin(w, eq(w.executionId, e.id))
    .where(
      and(
        eq(w.itemId, itemId),
        isNull(e.endedAt),
        exceptHead === undefined ? undefined : and(isNotNull(w.head), ne(w.head, exceptHead)),
      ),
    )
    .orderBy(asc(e.id));
  yield* getWorkItemSteps(q, itemId, true);
  const ended: string[] = [];
  for (const { id } of yield* q.all(open))
    if ((yield* stopExecutionSteps(q, id, reason, now)) === null) ended.push(id);
  return ended;
}

/* Invariant: The answers under this prefix count as a failure from now on, for every control plane. */
export function* failWorkResultsSteps(
  q: Q,
  itemId: string,
  keyPrefix: string,
  reason: string,
): Steps<void> {
  yield* getWorkItemSteps(q, itemId, true);
  for (const { id } of yield* q.all(standingAsks(q, itemId, keyPrefix)))
    yield* rejectResultSteps(q, id, reason);
}

const standingAsks = (q: Q, itemId: string, keyPrefix: string, keepPrefix?: string) => {
  const { execution: e, workExecution: w } = q.t;
  return q.orm
    .select({ id: e.id })
    .from(e)
    .innerJoin(w, eq(w.executionId, e.id))
    .where(
      and(
        eq(w.itemId, itemId),
        eq(w.dropped, false),
        sql`starts_with(${e.key}, ${keyPrefix})`,
        keepPrefix === undefined ? undefined : sql`NOT starts_with(${e.key}, ${keepPrefix})`,
      ),
    )
    .orderBy(asc(e.id));
};

/* Why: A check that got its answers and still couldn't finish has to ask again, not read the same answers. */
export function* dropWorkResultsSteps(
  q: Q,
  itemId: string,
  keyPrefix: string,
  reason: string,
  now: number,
  /* Why: Another version of the same check makes the answers of the older ones useless. */
  keepPrefix?: string,
): Steps<void> {
  yield* getWorkItemSteps(q, itemId, true);
  const { workExecution: w } = q.t;
  const asked = yield* q.all(standingAsks(q, itemId, keyPrefix, keepPrefix));
  for (const { id } of asked) {
    /* Why: An answer can come without the lock of the item, also between the list and this. */
    const state = (yield* lockExecutionSteps(q, id))!.state;
    if (isOpenExecution(state)) yield* cancelExecutionSteps(q, id, reason, now);
    else if (state === "done") yield* rejectResultSteps(q, id, reason);
    yield* q.exec(q.orm.update(w).set({ dropped: true }).where(eq(w.executionId, id)));
  }
}
