import { storedRow } from "./stored-row";
import {
  and,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  not,
  or,
  sql,
} from "drizzle-orm";
import { DEFAULT_LEASE_MS, storable, ulid } from "../core";
import { journalCaught } from "../journal";
import type { Q, Steps } from "./db";
import {
  closeExecutionJobSteps,
  enqueueJobOnceSteps,
  executionJobKey,
  extendJobLeaseSteps,
  isJobCurrentSteps,
  moveExecutionJobSteps,
  parkLeasedJobSteps,
  reenqueueJobSteps,
  type Job,
} from "./jobs";
import { executionHooks, heldForSending, neverSent, wasNeverSent } from "./execution-kinds";
import { releaseExecutionIssueVmSteps } from "./issue-vms";
import { jsonField, jsonFromText } from "./json-text";
import { endExecutionHelperSteps } from "./runner-helpers";
import { execution, type ExecutionFailure, type ExecutionState } from "./schema-pg";

type Row = typeof execution.$inferSelect;
export type { ExecutionFailure, ExecutionState };
export type ExecutionUsage = { questions: number; tokens: number };

export type NewExecution = {
  workspaceId: string;
  team: string | null;
  kind: string;
  /* Invariant: The same key gives the same execution. Only a retry makes another one, with the next number. */
  key: string;
  /* Security: Small and without secrets, since everyone who may see the work can read it. */
  input: unknown;
  changes: boolean;
  /* Why: The person who pressed, or null when a rule allowed it. */
  allowedBy: string | null;
  limitMs: number;
};

export type Execution = NewExecution & {
  id: string;
  number: number;
  state: ExecutionState;
  errors: number;
  lost: number;
  starts: number;
  result: unknown;
  reason: string | null;
  reasonCode: ExecutionFailure | null;
  usage: ExecutionUsage;
  deadlineAt: number | null;
  endsBy: number | null;
  looksAt: number | null;
  setupSince: number | null;
  dispatchId: string | null;
  createdAt: number;
  endedAt: number | null;
};

/* Invariant: Words that belong to an outcome. They are saved in its transaction, and the outcome stands without them. */
type Words = { also?(q: Q, now: number): Steps<void> };
export type ExecutionOutcome =
  | ({ result: unknown; usage?: ExecutionUsage } & Words)
  | { later: number; reason: string }
  /* Invariant: The step wants to be called again then. It gives its place back until that time. */
  | ({ lookAt: number } & Words)
  /* Invariant: Four others work, so a look that is due comes back then. Nothing was called. */
  | { noRoomUntil: number }
  /* Invariant: The plugin isn't set up, and nothing was called. It waits without an end. */
  | { setup: string }
  /* Invariant: The step itself says why it can't go on, so another try is no use. */
  | ({ problem: string } & Words)
  /* Invariant: Nobody can say what happened, so only a person decides whether it runs again. */
  | { unclear: string }
  | "away";

export type ExecutionFailed = { failed: string; code?: ExecutionFailure };
export type ExecutionAnswer = { result: unknown; usage?: ExecutionUsage } | ExecutionFailed;

export const EXECUTION_QUEUE = "execution";
export const EXECUTION_ENDED_QUEUE = "execution.ended";

const ERRORS = 3;
const LOST = 5;
const RETRY_MS = [10_000, 40_000];
const SETUP_MS = 60_000;
/* Why: A finished wake-up job is pruned after a week. Only before that does a missing one mean that it never came. */
const WAKE_KEPT_MS = 6 * 24 * 60 * 60_000;

type Open = "waiting" | "working" | "away" | "stopping";

export function isOpenExecution(state: ExecutionState): state is Open {
  return state === "waiting" || state === "working" || isSent(state);
}

/* Invariant: A command is out, so only an answer, its deadline or a stop ends it. */
const isSent = (state: ExecutionState) => state === "away" || state === "stopping";

function mapExecution(row: Row): Execution {
  const { result, usage, ...rest } = storedRow(execution, row, row.id);
  return {
    ...rest,
    result: (result as { value: unknown } | null)?.value ?? null,
    usage: (usage as ExecutionUsage | null) ?? { questions: 0, tokens: 0 },
  };
}

export function* executionSteps(q: Q, id: string): Steps<Execution | null> {
  const { execution: e } = q.t;
  const row = yield* q.one(q.orm.select().from(e).where(eq(e.id, id)));
  return row ? mapExecution(row) : null;
}

export function* executionsSteps(q: Q, ids: readonly string[]): Steps<Execution[]> {
  if (!ids.length) return [];
  const { execution: e } = q.t;
  return (yield* q.all(
    q.orm
      .select()
      .from(e)
      .where(inArray(e.id, [...ids])),
  )).map(mapExecution);
}

/* Invariant: Books one of the day's helper questions before it is asked. The lock makes the control planes book one
 * after the other. A question that is tried again keeps its place.
 */
export function* bookHelperQuestionSteps(
  q: Q,
  mine: Pick<Execution, "workspaceId" | "id" | "starts">,
  day: Readonly<{ since: number; most: number }>,
): Steps<boolean> {
  const { execution: e } = q.t;
  const key = JSON.stringify(["helper-questions", mine.workspaceId]);
  yield* q.exec(
    q.orm
      .select({ lock: sql`pg_advisory_xact_lock(hashtextextended(${key}, 0))` })
      .from(sql`(SELECT 1) AS lock_scope`),
  );
  const row = yield* q.one(
    q.orm
      .select({ booked: sql<number>`count(*)::int` })
      .from(e)
      .where(
        and(
          ...[eq(e.workspaceId, mine.workspaceId), eq(e.kind, "ask"), ne(e.id, mine.id)],
          ...[isNotNull(e.usage), or(isNull(e.endedAt), gte(e.endedAt, day.since))],
        ),
      ),
  );
  if (row!.booked >= day.most) return false;
  const booked = yield* q.one(
    q.orm
      .update(e)
      .set({ usage: { questions: 1, tokens: 0 } })
      .where(and(eq(e.id, mine.id), eq(e.state, "working"), eq(e.starts, mine.starts)))
      .returning({ id: e.id }),
  );
  return Boolean(booked);
}

/* Invariant: The lock order everywhere is the workflow run or the work item, then the execution, then its job. */
export function* lockExecutionSteps(q: Q, id: string): Steps<Execution | null> {
  const { execution: e } = q.t;
  const row = yield* q.one(q.orm.select().from(e).where(eq(e.id, id)).for("update"));
  return row ? mapExecution(row) : null;
}

export function* newestExecutionSteps(
  q: Q,
  workspaceId: string,
  key: string,
): Steps<Execution | null> {
  const { execution: e } = q.t;
  const row = yield* q.one(
    q.orm
      .select()
      .from(e)
      .where(and(eq(e.workspaceId, workspaceId), eq(e.key, key)))
      .orderBy(desc(e.number))
      .limit(1),
  );
  return row ? mapExecution(row) : null;
}

type Sent = { dispatchId: string; until: number };

/* Invariant: Null when somebody else used this number of the key first. The caller has to look at what they asked for. */
function* addExecutionSteps(
  q: Q,
  input: NewExecution,
  number: number,
  now: number,
  sent?: Sent,
): Steps<string | null> {
  const id = yield* insertExecutionSteps(q, input, number, now, sent);
  if (id !== null) yield* enqueueExecutionJobSteps(q, id, now, sent?.until);
  return id;
}

const enqueueExecutionJobSteps = (q: Q, id: string, now: number, runAt?: number) =>
  enqueueJobOnceSteps(q, {
    queue: EXECUTION_QUEUE,
    jobKey: executionJobKey(id),
    payload: { execution: id },
    ...(runAt === undefined ? {} : { runAt }),
    now,
  });

function* insertExecutionSteps(
  q: Q,
  input: NewExecution,
  number: number,
  now: number,
  sent?: Sent,
): Steps<string | null> {
  const id = ulid(now);
  const state = sent ? sentState(sent) : { state: "waiting" as const };
  const made = yield* q.one(
    q.orm
      .insert(q.t.execution)
      .values({ ...input, input: input.input ?? {}, id, number, ...state, createdAt: now })
      .onConflictDoNothing()
      .returning({ id: q.t.execution.id }),
  );
  return made ? id : null;
}

/* Invariant: For work that waits until whoever drives it can send its command. It has no job, since nothing is to be done for it
 * here. The caller has ended the number before it, or that one only saves its work.
 */
export function* holdForSendingSteps(q: Q, input: NewExecution, now: number): Steps<string> {
  const last = yield* newestExecutionSteps(q, input.workspaceId, input.key);
  const id = yield* insertExecutionSteps(q, input, (last?.number ?? 0) + 1, now);
  if (id === null) throw new Error("The execution before is still open");
  return id;
}

/* Invariant: `working` says that its turn has come, and its command is being made. */
export function* setHeldStateSteps(q: Q, id: string, state: "waiting" | "working"): Steps<void> {
  const { execution: e } = q.t;
  yield* q.exec(
    q.orm
      .update(e)
      .set({ state })
      .where(and(eq(e.id, id), isNull(e.dispatchId), isNull(e.endedAt))),
  );
}

/* Invariant: Gives the one that waited its command, in the transaction that saves that. Its time counts from here, and it gets
 * the next number when another one of its key failed in between.
 */
export function* sendHeldExecutionSteps(
  q: Q,
  id: string,
  {
    team,
    input,
    allowedBy,
    limitMs,
  }: Pick<NewExecution, "team" | "input" | "allowedBy" | "limitMs">,
  sent: Sent,
  now: number,
): Steps<void> {
  const row = yield* lockExecutionSteps(q, id);
  if (!row || !isOpenExecution(row.state) || row.dispatchId !== null)
    throw new Error("This execution doesn't wait to be sent");
  const newest = (yield* newestExecutionSteps(q, row.workspaceId, row.key))!;
  const { execution: e } = q.t;
  yield* q.exec(
    q.orm
      .update(e)
      .set({
        ...{ team, input: input ?? {}, allowedBy, limitMs },
        number: newest.id === id ? row.number : newest.number + 1,
        ...sentState(sent),
      })
      .where(eq(e.id, id)),
  );
  yield* enqueueExecutionJobSteps(q, id, now, sent.until);
}

const sentState = ({ dispatchId, until }: Sent) => ({
  ...{ state: "away" as const, starts: 1 },
  ...{ dispatchId, deadlineAt: until },
});

/* Invariant: For a command whose preparation somebody else did. It is saved in the transaction that saves the command,
 * so a control plane that dies before leaves nothing behind. The caller has ended the number before it.
 */
export function* sendExecutionSteps(
  q: Q,
  input: NewExecution,
  sent: Sent,
  now: number,
): Steps<string> {
  const last = yield* newestExecutionSteps(q, input.workspaceId, input.key);
  if (last && isOpenExecution(last.state)) throw new Error("The execution before is still open");
  const id = yield* addExecutionSteps(q, input, (last?.number ?? 0) + 1, now, sent);
  if (id === null) throw new Error("Another control plane sent this execution");
  return id;
}

function sameJson(a: unknown, b: unknown): boolean {
  return Bun.deepEquals(JSON.parse(JSON.stringify(a ?? {})), JSON.parse(JSON.stringify(b ?? {})));
}

type Ask = Pick<NewExecution, "kind" | "team" | "changes" | "input">;
const sameAsk = (a: Ask, b: Ask) =>
  a.kind === b.kind && a.team === b.team && a.changes === b.changes && sameJson(a.input, b.input);

/* Invariant: A key stands for what its first number asked for. Every ordinary start with it has to ask the same, whatever
 * a retry changed since, and gets the newest number. Who allowed it and its limit stay those of the first start.
 */
function* startedExecutionSteps(q: Q, input: NewExecution): Steps<string | null> {
  const last = yield* newestExecutionSteps(q, input.workspaceId, input.key);
  if (!last) return null;
  const { execution: e } = q.t;
  const first = yield* q.one(
    q.orm
      .select()
      .from(e)
      .where(and(eq(e.workspaceId, input.workspaceId), eq(e.key, input.key), eq(e.number, 1))),
  );
  if (!first || !sameAsk(first, input))
    throw new Error(`Execution key ${input.key} was already used for something else`);
  return last.id;
}

/* Invariant: A key that exists gives its newest execution, ended or not, and starts nothing. Whoever starts it at the same
 * moment and comes second is checked like everybody who comes later.
 */
export function* startExecutionSteps(q: Q, input: NewExecution, now: number): Steps<string> {
  const id =
    (yield* startedExecutionSteps(q, input)) ??
    (yield* addExecutionSteps(q, input, 1, now)) ??
    (yield* startedExecutionSteps(q, input));
  if (id === null) throw new Error("The execution that has this key is not readable");
  return id;
}

/* Why: Names the execution that the person saw, so a second press can't start a third one.
 * Invariant: When there is a newer number, or this one is still open, it gives that one. It throws when the caller
 * brought an input and that one works on another, so nobody takes somebody else's work for its own.
 */
export function* retryExecutionSteps(
  q: Q,
  seen: string,
  by: string | null,
  now: number,
  input?: unknown,
): Steps<string> {
  const row = yield* lockExecutionSteps(q, seen);
  if (!row) throw new Error("The execution to retry does not exist");
  const newest = (yield* newestExecutionSteps(q, row.workspaceId, row.key))!;
  if (newest.id !== row.id || isOpenExecution(row.state)) return retriedAs(newest, input);
  const { workspaceId, team, kind, key, changes, limitMs } = row;
  const next = { workspaceId, team, kind, key, changes, limitMs, allowedBy: by };
  const id = yield* addExecutionSteps(
    q,
    { ...next, input: input === undefined ? row.input : input },
    row.number + 1,
    now,
  );
  return id ?? retriedAs((yield* newestExecutionSteps(q, workspaceId, key))!, input);
}

function retriedAs(newest: Execution, input: unknown): string {
  if (input !== undefined && !sameJson(newest.input, input))
    throw new Error(`Execution key ${newest.key} already goes on with something else`);
  return newest.id;
}

type Ending = Exclude<ExecutionState, Open>;

export const TOOK_TOO_LONG = { failed: "It took too long.", code: "timed_out" } as const;
const failure = ({ failed, code }: ExecutionFailed) => ({ reason: failed, reasonCode: code });
export const looksOf = ({ kind }: Pick<Execution, "kind">) => executionHooks[kind]?.looks === true;

/* Invariant: The limit of an attempt here. Another control plane that goes on with it gets no more time. The deadline of
 * a kind that looks belongs to the change outside, so it ends no look, and what a look finds counts whenever it comes.
 */
const isLate = (row: Execution, now: number) => !looksOf(row) && row.deadlineAt! <= now;

/* Invariant: Its end over all looks and tries. While it waits for its plugin it has none. */
const isOver = (row: Execution, now: number) =>
  row.endsBy !== null && row.setupSince === null && row.endsBy <= now;
const untilEnd = (row: Execution, at: number) =>
  row.endsBy === null || row.setupSince !== null ? at : Math.min(at, row.endsBy);

/* Invariant: How long whoever began it may work on it now. */
export const executionTimeLeft = (row: Execution, now: number) =>
  looksOf(row) ? row.limitMs : Math.max(0, row.deadlineAt! - now);

/* Invariant: The end of one that has no result. What it changes outside may have happened once somebody worked on it, sent
 * a command or began before it only looked. Nobody may take that for failed or stopped.
 */
function endingOf(row: Execution, otherwise: "failed" | "cancelled"): Ending {
  const acted = row.state === "working" || isSent(row.state) || (looksOf(row) && row.starts > 0);
  return row.changes && acted ? "unclear" : otherwise;
}

/* Invariant: The only place that ends an execution. The caller has locked it. The end, the closed job and the
 * wake-up for the one who asked are one transaction.
 */
function* endExecutionSteps(
  q: Q,
  row: Execution,
  state: Ending,
  now: number,
  more: Partial<Pick<Execution, "reason" | "reasonCode" | "errors" | "lost" | "usage">> & {
    result?: unknown;
  } = {},
): Steps<void> {
  const { execution: e } = q.t;
  const { result, usage, reason = null, ...rest } = more;
  yield* q.exec(
    q.orm
      .update(e)
      .set({
        ...rest,
        reason: reason && storable(reason),
        state,
        endedAt: now,
        ...(state === "done"
          ? { result: jsonFromText(JSON.stringify({ value: result ?? null })) }
          : {}),
        ...(usage ? { usage } : {}),
      })
      .where(eq(e.id, row.id)),
  );
  const over = executionHooks[row.kind]?.over;
  if (over) yield* over(q, row, now);
  /* Invariant: Whatever ends the execution also stops its job on the runner and gives its VM up. */
  yield* endExecutionHelperSteps(q, row.id, now);
  yield* releaseExecutionIssueVmSteps(q, row.id, now);
  yield* closeExecutionJobSteps(q, row.id, now);
  if (!wasNeverSent(row)) yield* wakeForEndSteps(q, row.id, now);
}

function* wakeForEndSteps(q: Q, id: string, now: number) {
  return yield* enqueueJobOnceSteps(q, wakeOf(id, now));
}

const wakeOf = (id: string, now: number) => ({
  queue: EXECUTION_ENDED_QUEUE,
  jobKey: `ended:${id}`,
  payload: { execution: id },
  now,
});

/* Invariant: What one control plane got from `beginExecutionSteps`. A later start makes it worthless. */
export type ExecutionClaim = Readonly<{ job: Job; id: string; starts: number }>;

/* Invariant: Gives the locked execution only to its newest start, while that one still has the job. Whoever takes the
 * job over has to lock the execution first, so nothing changes hands before the caller's transaction ends.
 */
function* lockClaimedSteps(q: Q, claim: ExecutionClaim, now?: number): Steps<Execution | null> {
  const row = yield* lockExecutionSteps(q, claim.id);
  if (!row || !isOpenExecution(row.state) || row.starts !== claim.starts) return null;
  return (yield* isJobCurrentSteps(q, claim.job, now)) ? row : null;
}

/* Invariant: False when this control plane may not act for the execution any more: somebody else has it, its lease ran out
 * or its time is over. True keeps it locked, so nobody can end it before the caller's transaction does.
 */
export function* holdExecutionSteps(q: Q, claim: ExecutionClaim, now: number): Steps<boolean> {
  const row = yield* lockClaimedSteps(q, claim, now);
  return row?.state === "working" && !isLate(row, now);
}

/* Invariant: Right before the code of a plugin runs, in the transaction that locked the execution with
 * `holdExecutionSteps`. The first call sets the end, and one after a wait for the plugin moves it by that time, once. Gives
 * when this call has to be over.
 */
export function* callExecutionSteps(
  q: Q,
  id: string,
  lastsMs: number | null,
  now: number,
): Steps<number> {
  const row = (yield* lockExecutionSteps(q, id))!;
  if (row.changes && row.endsBy !== null)
    throw new Error("It may have changed something outside, so Paws doesn't call it again.");
  const held = row.setupSince === null ? 0 : Math.max(0, now - row.setupSince);
  const first = lastsMs === null ? null : now + lastsMs;
  const endsBy = row.endsBy === null ? first : row.endsBy + held;
  const deadlineAt = Math.min(row.deadlineAt!, endsBy ?? Infinity);
  const { execution: e } = q.t;
  yield* q.exec(
    q.orm
      .update(e)
      .set({ endsBy, deadlineAt, looksAt: null, setupSince: null })
      .where(eq(e.id, id)),
  );
  return deadlineAt;
}

/* Invariant: Before one more change outside, and only for a kind that looks. It renews the lease and the deadline in one
 * transaction, so it works after both ran out too, as long as nobody took the job. A look has to wait until this deadline
 * before it may say that the change didn't happen.
 */
export function* renewExecutionSteps(q: Q, claim: ExecutionClaim, now: number): Steps<boolean> {
  const row = yield* lockClaimedSteps(q, claim);
  if (row?.state !== "working") return false;
  const { execution: e } = q.t;
  yield* q.exec(
    q.orm
      .update(e)
      .set({ deadlineAt: now + row.limitMs })
      .where(eq(e.id, row.id)),
  );
  return yield* extendJobLeaseSteps(q, claim.job, now, DEFAULT_LEASE_MS);
}

/* Invariant: Called in the transaction that saves the command, so no answer can come before it. False means that this
 * control plane may not send, and the caller has to roll the command back.
 */
export function* awayExecutionSteps(
  q: Q,
  claim: ExecutionClaim,
  sent: Sent,
  now: number,
): Steps<boolean> {
  if (!(yield* holdExecutionSteps(q, claim, now))) return false;
  const { execution: e } = q.t;
  yield* q.exec(
    q.orm
      .update(e)
      .set({ state: "away", dispatchId: sent.dispatchId, deadlineAt: sent.until, reason: null })
      .where(eq(e.id, claim.id)),
  );
  return true;
}

/* Invariant: For whoever learned the outcome another way. Whoever works on it loses its claim. */
export function* settleExecutionSteps(q: Q, id: string, result: unknown, now: number): Steps<void> {
  const row = yield* lockExecutionSteps(q, id);
  if (row && isOpenExecution(row.state)) yield* endExecutionSteps(q, row, "done", now, { result });
}

/* Security: An answer has to name the command that it is about, so an older command can't end a newer one. */
export function* answerExecutionSteps(
  q: Q,
  id: string,
  dispatchId: string,
  came: ExecutionAnswer,
  now: number,
): Steps<"saved" | "duplicate" | "refused"> {
  const row = yield* lockExecutionSteps(q, id);
  if (!row || row.dispatchId !== dispatchId) return "refused";
  if (row.state === "done" || row.state === "failed") return "duplicate";
  if (!isSent(row.state)) return "refused";
  /* Why: Somebody stopped it too late when the answer says what it changed outside. */
  if (row.state === "stopping" && !(row.changes && "result" in came))
    yield* endStoppedSteps(q, row, now);
  else yield* endByAnswerSteps(q, row, came, now);
  return "saved";
}

function* endStoppedSteps(q: Q, row: Execution, now: number): Steps<Ending> {
  const state = endingOf(row, "cancelled");
  yield* endExecutionSteps(q, row, state, now, { reason: row.reason });
  return state;
}

/* Invariant: An answer counts whenever it comes, also after the deadline, until something else ended the execution. */
function* endByAnswerSteps(q: Q, row: Execution, came: ExecutionAnswer, now: number) {
  if ("failed" in came)
    yield* endExecutionSteps(q, row, endingOf(row, "failed"), now, failure(came));
  else yield* endExecutionSteps(q, row, "done", now, came);
}

/* Invariant: Whoever asked can't use this result, so the next ask with its key runs again. A result that counts has no
 * reason.
 */
export function* rejectResultSteps(q: Q, id: string, reason: string): Steps<void> {
  const { execution: e } = q.t;
  yield* q.exec(
    q.orm
      .update(e)
      .set({ reason })
      .where(and(eq(e.id, id), eq(e.state, "done"))),
  );
}

/* Invariant: Stop can't take back a change that was sent outside, so that one ends as unclear. */
export function* cancelExecutionSteps(
  q: Q,
  id: string,
  reason: string,
  now: number,
): Steps<Ending | null> {
  const row = yield* lockExecutionSteps(q, id);
  if (!row || !isOpenExecution(row.state)) return null;
  const state = endingOf(row, "cancelled");
  yield* endExecutionSteps(q, row, state, now, { reason });
  return state;
}

/* Invariant: Ends an execution whose machine is done with it or gone. Null when it was over already. */
export function* failExecutionSteps(
  q: Q,
  id: string,
  reason: string,
  now: number,
): Steps<Ending | null> {
  const row = yield* lockExecutionSteps(q, id);
  if (!row || !isOpenExecution(row.state)) return null;
  if (row.state === "stopping") return yield* endStoppedSteps(q, row, now);
  const state = endingOf(row, "failed");
  yield* endExecutionSteps(q, row, state, now, { reason });
  return state;
}

/* Invariant: A command that is out can save its work first. Until then the execution is still open and keeps the first
 * reason. Gives the time at which Paws lets go at the latest, or null when it is over.
 */
export function* stopExecutionSteps(
  q: Q,
  id: string,
  reason: string,
  now: number,
): Steps<number | null> {
  const row = yield* lockExecutionSteps(q, id);
  if (!row || !isOpenExecution(row.state)) return null;
  if (row.state === "stopping" && row.deadlineAt! > now) return row.deadlineAt;
  const stop = row.state === "away" ? executionHooks[row.kind]?.stop : undefined;
  const until = stop ? yield* stop(q, row, now) : null;
  if (until === null) {
    if (row.state === "stopping") yield* endStoppedSteps(q, row, now);
    else yield* cancelExecutionSteps(q, id, reason, now);
    return null;
  }
  const { execution: e } = q.t;
  yield* q.exec(
    q.orm
      .update(e)
      .set({ state: "stopping", deadlineAt: until, reason: storable(reason) })
      .where(eq(e.id, id)),
  );
  yield* moveExecutionJobSteps(q, id, until);
  return until;
}

/* Invariant: For what a team may not do any more. It takes the locks in one order, so two of these can't block each other. */
export function* cancelTeamExecutionsSteps(
  q: Q,
  of: Readonly<{ workspaceId: string; team: string; kind: string }>,
  reason: string,
  now: number,
): Steps<void> {
  const { execution: e } = q.t;
  const open = yield* q.all(
    q.orm
      .select({ id: e.id })
      .from(e)
      .where(
        and(
          ...[eq(e.workspaceId, of.workspaceId), eq(e.team, of.team), eq(e.kind, of.kind)],
          isNull(e.endedAt),
        ),
      )
      .orderBy(e.id),
  );
  for (const { id } of open) yield* cancelExecutionSteps(q, id, reason, now);
}

/* Invariant: Gives the execution to the one control plane that holds its job, or ends or parks it and gives null. */
export function* beginExecutionSteps(
  q: Q,
  job: Job,
  id: string,
  now: number,
): Steps<Execution | null> {
  const row = yield* lockExecutionSteps(q, id);
  if (!(yield* isJobCurrentSteps(q, job, now))) return null;
  if (!row || !isOpenExecution(row.state)) {
    yield* closeExecutionJobSteps(q, id, now);
    return null;
  }
  if (isSent(row.state)) {
    if (row.deadlineAt! > now) yield* parkSteps(q, job, row.id, row.deadlineAt!);
    else if (row.state === "stopping") yield* endStoppedSteps(q, row, now);
    else yield* dueSteps(q, job, row, now);
    return null;
  }
  const lost = row.lost + Number(row.state === "working");
  if (lost > row.lost && row.changes && !looksOf(row)) {
    yield* endExecutionSteps(q, row, "unclear", now, {
      lost,
      reason: "Paws stopped while this was running.",
    });
    return null;
  }
  if (isOver(row, now)) {
    yield* endExecutionSteps(q, row, endingOf(row, "failed"), now, {
      lost,
      ...failure(TOOK_TOO_LONG),
    });
    return null;
  }
  if (lost >= LOST) {
    const state = row.changes ? "unclear" : "failed";
    yield* endExecutionSteps(q, row, state, now, { lost, reason: "It never came to an end." });
    return null;
  }
  if (lost > row.lost && isLate(row, now)) {
    yield* tryAgainSteps(q, job, { ...row, lost }, TOOK_TOO_LONG, now);
    return null;
  }
  if (lost > row.lost) yield* againSteps(q, row);
  const starts = row.starts + 1;
  const deadlineAt = untilEnd(row, row.deadlineAt ?? now + row.limitMs);
  const begun = { state: "working" as const, lost, starts, deadlineAt };
  const { execution: e } = q.t;
  yield* q.exec(q.orm.update(e).set(begun).where(eq(e.id, id)));
  return { ...row, ...begun };
}

function* dueSteps(q: Q, job: Job, row: Execution, now: number): Steps<void> {
  const due = executionHooks[row.kind]?.due;
  const came = due ? yield* due(q, row, now) : null;
  if (!came) {
    return yield* endExecutionSteps(q, row, endingOf(row, "failed"), now, failure(TOOK_TOO_LONG));
  }
  if ("stop" in came) {
    const until = yield* stopExecutionSteps(q, row.id, came.stop, now);
    if (until !== null) yield* parkSteps(q, job, row.id, until);
    return;
  }
  if (!("later" in came)) return yield* endByAnswerSteps(q, row, came, now);
  const { execution: e } = q.t;
  yield* q.exec(q.orm.update(e).set({ deadlineAt: came.later }).where(eq(e.id, row.id)));
  yield* parkSteps(q, job, row.id, came.later);
}

/* Why: The execution is locked, so a lease that ran out a moment ago is still this one's until somebody takes the job. */
function* parkSteps(q: Q, job: Job, id: string, runAt: number) {
  return yield* parkLeasedJobSteps(q, job, {
    runAt,
    payload: { execution: id },
    attempts: 0,
    renew: true,
  });
}

/* Invariant: False when somebody else has the job by now, or the execution was cancelled. That outcome is dropped. A lease
 * that ran out before anybody took the job drops nothing, since Paws would only do the work twice. A result after the
 * deadline doesn't count.
 */
export function* saveExecutionSteps(
  q: Q,
  claim: ExecutionClaim,
  came: ExecutionOutcome | (ExecutionFailed & { again: boolean }),
  now: number,
): Steps<boolean> {
  const { job, id } = claim;
  const row = yield* lockClaimedSteps(q, claim);
  if (!row) return false;
  if (isSent(row.state)) return yield* parkSteps(q, job, id, row.deadlineAt!);
  if (came === "away") {
    yield* endExecutionSteps(q, row, "failed", now, { reason: "It was sent to nobody." });
    return true;
  }
  if ("result" in came) {
    const { also, ...rest } = came;
    const { usage } = rest;
    if (isLate(row, now))
      yield* endExecutionSteps(q, row, endingOf(row, "failed"), now, {
        ...failure(TOOK_TOO_LONG),
        usage,
      });
    else {
      yield* endExecutionSteps(q, row, "done", now, rest);
      yield* wordsSteps(q, also, now);
    }
    return true;
  }
  if ("unclear" in came) {
    yield* endExecutionSteps(q, row, "unclear", now, { reason: came.unclear });
    return true;
  }
  if ("problem" in came) {
    const reason = came.problem;
    yield* endExecutionSteps(q, row, endingOf(row, "failed"), now, { reason });
    yield* wordsSteps(q, came.also, now);
    return true;
  }
  /* Why: Only trouble with nothing good in between is a loop. A long wait outlives many restarts. */
  const good = { errors: 0, lost: 0 };
  if ("lookAt" in came) {
    if (isOver(row, now)) {
      yield* endExecutionSteps(q, row, endingOf(row, "failed"), now, failure(TOOK_TOO_LONG));
      return true;
    }
    const looksAt = untilEnd(row, came.lookAt);
    if (!(yield* waitSteps(q, job, row, looksAt, { ...good, looksAt, reason: null }))) return false;
    yield* wordsSteps(q, came.also, now);
    return true;
  }
  if ("noRoomUntil" in came)
    return yield* waitSteps(q, job, row, came.noRoomUntil, { looksAt: row.looksAt ?? now });
  if ("setup" in came) {
    const since = { setupSince: row.setupSince ?? now, looksAt: null };
    const held = { ...row, ...since };
    return yield* waitSteps(q, job, held, now + SETUP_MS, { ...since, reason: came.setup });
  }
  if ("later" in came)
    return yield* waitSteps(q, job, row, came.later, { ...good, reason: storable(came.reason) });
  if (came.again) return yield* tryAgainSteps(q, job, row, came, now);
  yield* endExecutionSteps(q, row, "failed", now, failure(came));
  return true;
}

function* wordsSteps(q: Q, also: Words["also"], now: number): Steps<void> {
  if (!also) return;
  try {
    yield* q.transaction((inner) => also(inner, now));
  } catch (error) {
    // Why: A failure has to reach Retry, and a result counts, also when nobody can read its words.
    journalCaught(error, "executions.words", null);
  }
}

/* Invariant: Puts it off. False when somebody else has the job by now. It comes back at its end at the latest. */
function* waitSteps(
  q: Q,
  job: Job,
  row: Execution,
  until: number,
  changed: Partial<Row>,
): Steps<boolean> {
  if (!(yield* parkSteps(q, job, row.id, untilEnd(row, until)))) return false;
  const { execution: e } = q.t;
  yield* q.exec(
    q.orm
      .update(e)
      .set({ state: "waiting", ...nextDeadline(row), ...changed })
      .where(eq(e.id, row.id)),
  );
  return true;
}

/* Invariant: What ends an attempt with an error, here or because Paws was away for longer than its limit. */
function* tryAgainSteps(
  q: Q,
  job: Job,
  row: Execution,
  came: ExecutionFailed,
  now: number,
): Steps<boolean> {
  const errors = row.errors + 1;
  const { lost } = row;
  const next = now + (RETRY_MS[errors - 1] ?? 0);
  if (errors >= ERRORS || (row.changes && !looksOf(row)) || isOver(row, next)) {
    const why = failure(isOver(row, now) ? TOOK_TOO_LONG : came);
    yield* endExecutionSteps(q, row, endingOf(row, "failed"), now, { errors, lost, ...why });
    return true;
  }
  if (!(yield* waitSteps(q, job, row, next, { errors, lost, reason: storable(came.failed) })))
    return false;
  yield* againSteps(q, row);
  return true;
}

function* againSteps(q: Q, row: Execution): Steps<void> {
  const again = executionHooks[row.kind]?.again;
  if (again) yield* again(q, row);
}

/* Invariant: The next attempt gets a time of its own, and only a kind that looks keeps its deadline. */
const nextDeadline = (row: Execution) => (looksOf(row) ? {} : { deadlineAt: null });

/* Invariant: Whether an open one takes a place for work. A look that is due takes one before it begins, so nothing new goes
 * before it.
 */
export const takesPlace = ({ looksAt, setupSince }: Execution, now: number) =>
  looksAt === null ? setupSince === null : looksAt <= now;
/* Invariant: Whether its code may run now. One that waits for its plugin or its next look has to ask for a place again. */
export const hasPlace = ({ looksAt, setupSince }: Execution) =>
  looksAt === null && setupSince === null;

/* Why: They look again by themselves within a minute, and an admin who just set up the plugin shouldn't wait for that. */
export function* wakeForSetupSteps(
  q: Q,
  workspaceId: string | undefined,
  now: number,
): Steps<void> {
  const { execution: e } = q.t;
  const held = yield* q.all(
    q.orm
      .select({ id: e.id })
      .from(e)
      .where(
        and(
          ...[isNull(e.endedAt), isNotNull(e.setupSince)],
          workspaceId === undefined ? undefined : eq(e.workspaceId, workspaceId),
        ),
      )
      .orderBy(e.id),
  );
  for (const { id } of held)
    yield* q.transaction(function* (tx) {
      const row = yield* lockExecutionSteps(tx, id);
      if (row?.state === "waiting" && row.setupSince !== null)
        yield* moveExecutionJobSteps(tx, id, now);
    });
}

/* Why: The queue gives a job up after too many failures, and a person or an update can remove one. An open execution
 * without a job would wait for ever, and so would whoever asked for one that ended without a wake-up.
 */
export function* repairExecutionsSteps(q: Q, now: number, limit = 200): Steps<number> {
  const { execution: e, job: j } = q.t;
  const jobOf = (prefix: string) => eq(j.jobKey, sql`${prefix}::text || ${e.id}`);
  const stuck = yield* q.all(
    q.orm
      .select({ id: e.id })
      .from(e)
      .leftJoin(j, jobOf("execution:"))
      .where(
        and(
          ...[isNull(e.endedAt), not(heldForSending(e))],
          or(isNull(j.id), inArray(j.status, ["done", "cancelled", "dead"])),
        ),
      )
      .limit(limit),
  );
  let repaired = 0;
  for (const { id } of stuck) {
    repaired += yield* q.transaction(function* (tx) {
      const row = yield* lockExecutionSteps(tx, id);
      if (!row || !isOpenExecution(row.state)) return 0;
      const { armed } = yield* reenqueueJobSteps(tx, {
        queue: EXECUTION_QUEUE,
        jobKey: executionJobKey(id),
        payload: { execution: id },
        runAt: isSent(row.state) ? row.deadlineAt! : Math.max(now, row.looksAt ?? now),
        now,
      });
      return Number(armed);
    });
  }
  const over = yield* q.all(
    q.orm
      .select({ id: e.id })
      .from(e)
      .innerJoin(j, jobOf("execution:"))
      .where(and(isNotNull(e.endedAt), inArray(j.status, ["pending", "running"])))
      .limit(limit),
  );
  for (const { id } of over) yield* closeExecutionJobSteps(q, id, now);
  const unheard = yield* q.all(
    q.orm
      .select({ id: e.id })
      .from(e)
      .leftJoin(j, jobOf("ended:"))
      .where(
        and(
          ...[lte(e.endedAt, now), gt(e.endedAt, now - WAKE_KEPT_MS)],
          ...[isNull(j.id), not(neverSent(e))],
        ),
      )
      .limit(limit),
  );
  const givenUp = yield* q.all(
    q.orm
      .select({ id: e.id })
      .from(j)
      .innerJoin(e, eq(e.id, jsonField(j.payload, "execution")))
      .where(and(eq(j.queue, EXECUTION_ENDED_QUEUE), inArray(j.status, ["cancelled", "dead"])))
      .limit(limit),
  );
  const silent = [...unheard, ...givenUp];
  /* Why: Two control planes can repair at once, and the second one would insert the same job again. */
  for (const { id } of silent)
    yield* q.transaction(function* (tx) {
      yield* lockExecutionSteps(tx, id);
      yield* reenqueueJobSteps(tx, wakeOf(id, now));
    });
  return repaired + over.length + silent.length;
}
