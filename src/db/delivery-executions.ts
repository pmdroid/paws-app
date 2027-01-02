import { and, eq, gt, sql } from "drizzle-orm";
import { JOB_KIND, isTerminalWorkItemState, repositoryIdOf } from "../core";
import type { Db, Q, Steps } from "./db";
import {
  cancelExecutionSteps,
  isOpenExecution,
  lockExecutionSteps,
  newestExecutionSteps,
  retryExecutionSteps,
  settleExecutionSteps,
  startExecutionSteps,
  type Execution,
} from "./executions";
import { getWorkItemSteps } from "./items";
import { enqueueJobSteps } from "./jobs";
import { jsonField, jsonFromText } from "./json-text";
import { getWorkItemRepositorySteps } from "./repositories";
import { itemOwnerScopeRowSteps } from "./runner-eligibility";
import { getItemPullRequestSteps } from "./stop-response";
import { linkStepSteps } from "./work-place";

export const MERGE_EXECUTION = "merge";
export const PULL_EXECUTION = "pull-request";
type Kind = typeof MERGE_EXECUTION | typeof PULL_EXECUTION;
/* Invariant: After this time, a request that Paws sent can't change anything at the code host any more. */
const LIMIT_MS = 90_000;
/* Why: So that a code host that answers is looked at before a person's stop ends the look. */
const LOOKS_MS = 60_000;

export type MergeInput = Readonly<{
  itemId: string;
  repository: string;
  number: number;
  url: string | null;
  /* Security: The exact commit that passed Closeout. Nothing else may be merged under this execution. */
  head: string;
  base?: string;
  /* Why: The code host's own merge queue merges it, so the call only adds it there. */
  queue?: true;
}>;
/* Invariant: `looked` means that Paws only saw afterwards how it ended. */
export type MergeCame = Readonly<
  { looked?: true; seen?: true } & (
    | { merged: true; commit: string | null }
    /* Invariant: `left` means that the code host said that the pull request is no longer in its merge queue. */
    | { merged: false; outcome: string; left?: true }
  )
>;
export type MergeExecution = Omit<Execution, "input" | "result"> & {
  input: MergeInput;
  result: MergeCame | null;
};

export type PullInput = Readonly<{
  itemId: string;
  repository: string;
  branch: string;
  head: string;
  /* Why: The pull request that already belonged to the work before the call. */
  number?: number;
  /* Security: The person that Paws may open it as. Paws' own bot is the other one. */
  member?: string;
  /* Why: Closeout still looks at the commit. The draft is there only so that CI runs. */
  early?: true;
}>;
export type PullCame = Readonly<{ outcome: string; number?: number; url?: string }>;
export type PullExecution = Omit<Execution, "input" | "result"> & {
  input: PullInput;
  result: PullCame | null;
};

function* newestSteps(q: Q, itemId: string, kind: Kind): Steps<Execution | null> {
  const scope = yield* itemOwnerScopeRowSteps(q, itemId);
  return scope?.workspaceId
    ? yield* newestExecutionSteps(q, scope.workspaceId, `${kind}:${itemId}`)
    : null;
}

export const mergeExecutionSteps = (q: Q, itemId: string) =>
  newestSteps(q, itemId, MERGE_EXECUTION) as Steps<MergeExecution | null>;

export const pullExecutionSteps = (q: Q, itemId: string) =>
  newestSteps(q, itemId, PULL_EXECUTION) as Steps<PullExecution | null>;

/* Invariant: Gives a new execution, or the one that is still open. Only a new one may act. */
export function* askDeliverySteps(
  q: Q,
  kind: Kind,
  input: MergeInput | PullInput,
  now: number,
): Steps<string> {
  const { itemId } = input;
  yield* getWorkItemSteps(q, itemId, true);
  const last = yield* newestSteps(q, itemId, kind);
  if (last && isOpenExecution(last.state)) return last.id;
  const id = last
    ? yield* retryExecutionSteps(q, last.id, null, now, input)
    : yield* firstAskSteps(q, kind, input, now);
  yield* linkStepSteps(q, itemId, kind === MERGE_EXECUTION ? "merge" : "pull_request", id);
  return id;
}

function* firstAskSteps(
  q: Q,
  kind: Kind,
  input: MergeInput | PullInput,
  now: number,
): Steps<string> {
  const scope = yield* itemOwnerScopeRowSteps(q, input.itemId);
  if (!scope?.workspaceId) throw new Error("This work belongs to no workspace.");
  return yield* startExecutionSteps(
    q,
    {
      ...{ workspaceId: scope.workspaceId, team: scope.teamId, allowedBy: null },
      ...{ kind, key: `${kind}:${input.itemId}`, input, changes: true, limitMs: LIMIT_MS },
    },
    now,
  );
}

/* Invariant: True from right before the merge call until Paws knows that it changed nothing, or until the merged item is
 * closed. Nothing may stop or restart the work in between.
 */
export function* mergeCallInFlightSteps(q: Q, itemId: string): Steps<boolean> {
  const merge = yield* mergeExecutionSteps(q, itemId);
  if (!merge) return false;
  if (isOpenExecution(merge.state)) return true;
  if (merge.state !== "done" || !merge.result?.merged) return false;
  const item = yield* getWorkItemSteps(q, itemId);
  return item !== null && !isTerminalWorkItemState(item.state);
}

export async function mergeCallInFlight(store: Db, itemId: string): Promise<boolean> {
  return store.run((q) => mergeCallInFlightSteps(q, itemId));
}

/* Why: A code host that Paws can't read any more would keep the work from being stopped for ever. The merge call is long
 * over by then, so a person can stop the work and look there. Null while the stop has to wait.
 */
export function* giveMergeUpSteps(q: Q, itemId: string, now: number): Steps<string | null> {
  const merge = yield* mergeExecutionSteps(q, itemId);
  if (merge?.state !== "waiting" || merge.starts < 2) return null;
  if (merge.deadlineAt === null || merge.deadlineAt + LOOKS_MS > now) return null;
  const reason = `Paws can't see whether pull request #${merge.input.number} merged. Look at it on the code host.`;
  yield* getWorkItemSteps(q, itemId, true);
  return (yield* cancelExecutionSteps(q, merge.id, reason, now)) && reason;
}

/* Why: How a lost merge call ended is dealt with once: Closeout checks the commit again, or a person is asked. */
export function* seeMergeSteps(q: Q, merge: Pick<MergeExecution, "id">): Steps<void> {
  yield* noteResultSteps(q, merge.id, { seen: true });
}

/* Invariant: Called in a transaction. Adds to what is saved now, since whoever notes something read it a while ago. */
function* noteResultSteps(q: Q, id: string, note: object): Steps<void> {
  const { execution: e } = q.t;
  const value = { ...((yield* lockExecutionSteps(q, id))?.result as object | null), ...note };
  yield* q.exec(
    q.orm
      .update(e)
      .set({ result: jsonFromText(JSON.stringify({ value })) })
      .where(eq(e.id, id)),
  );
}

/* Why: The item can learn of its merge before the one who sent it does, such as from an event of the code host. */
export function* endMergeExecutionSteps(
  q: Q,
  itemId: string,
  commit: string | null,
  now: number,
): Steps<void> {
  const merge = yield* mergeExecutionSteps(q, itemId);
  const came: MergeCame = { merged: true, commit, looked: true };
  if (merge) yield* settleExecutionSteps(q, merge.id, came, now);
}

export type LeaveQueue = Readonly<{ work: string; repository: string; number: number }>;

/* Invariant: True from when the code host's merge queue took the pull request until the host says that it is out. */
export function inHostQueue(
  merge: MergeExecution | null,
): merge is MergeExecution & { result: MergeCame & { merged: false } } {
  if (merge?.state !== "done" || !merge.result || merge.result.merged) return false;
  return merge.result.outcome === "queued" && !merge.result.left;
}

/* Security: Something said that the pull request went into the code host's merge queue, or nobody saw how the call that adds it
 * ended, and the host didn't say yet that it is out.
 */
export const mayBeInHostQueue = (merge: MergeExecution): boolean =>
  inHostQueue(merge) ||
  (merge.state === "unclear" && merge.input.queue === true && !leftQueue(merge));

export function* maybeInHostQueueSteps(q: Q, itemId: string, number: number): Steps<boolean> {
  const merge = yield* mergeExecutionSteps(q, itemId);
  return merge !== null && merge.input.number === number && mayBeInHostQueue(merge);
}

const leftQueue = (merge: MergeExecution | null): boolean =>
  merge?.result != null && "left" in merge.result;

/* Why: A person can put the pull request in as well. Without this record, nobody would take it out after a stop.
 * Invariant: Work that left the merge lane during the look gets its pull request taken out all the same.
 * Security: `before` is what Paws knew before it asked the code host. False when the pull request merged or left the queue
 * since then, so the answer is older than that and says nothing.
 */
export function* sawInHostQueueSteps(
  q: Q,
  input: MergeInput & { queue: true },
  before: MergeExecution | null,
  now: number,
): Steps<boolean> {
  const item = yield* getWorkItemSteps(q, input.itemId, true);
  const merge = yield* mergeExecutionSteps(q, input.itemId);
  if (!item || (merge && isOpenExecution(merge.state))) return false;
  if (merge?.result?.merged && merge.input.number === input.number) return false;
  if (leftQueue(merge) && !(leftQueue(before) && merge?.id === before?.id)) return false;
  if (!inHostQueue(merge) || merge.input.number !== input.number) {
    const id = yield* askDeliverySteps(q, MERGE_EXECUTION, input, now);
    const came: MergeCame = { merged: false, outcome: "queued", looked: true };
    yield* settleExecutionSteps(q, id, came, now);
  }
  if (item.state !== "merge_queue") yield* leaveHostQueueSteps(q, input.itemId, now);
  return true;
}

export const leftHostQueueSteps = (q: Q, { id }: Pick<MergeExecution, "id">) =>
  noteResultSteps(q, id, { left: true });

/* Why: The code host would still merge the pull request of work that is stopped or leaves the merge lane. A person can have put
 * it in since Paws last looked, so Paws asks about it even if it never saw it there.
 * Invariant: The payload names no `itemId`, since nothing that ends the jobs of the work may end this one.
 */
export function* leaveHostQueueSteps(q: Q, itemId: string, now: number): Steps<void> {
  const merge = yield* mergeExecutionSteps(q, itemId);
  const known = merge && mayBeInHostQueue(merge) ? merge.input : null;
  const pull = known ? null : yield* getItemPullRequestSteps(q, itemId);
  const bound = pull ? yield* getWorkItemRepositorySteps(q, itemId) : null;
  const at =
    known ??
    (pull && bound ? { repository: repositoryIdOf(bound), number: pull.pullNumber } : null);
  if (!at) return;
  const payload: LeaveQueue = { work: itemId, repository: at.repository, number: at.number };
  yield* enqueueJobSteps(q, { queue: JOB_KIND.leaveMergeQueue, payload, now });
}

/* Why: The merge job waits for a lost call or for its workflow. Both end once, so it reads the pull request again at once. */
export function* wakeMergeCallSteps(q: Q, itemId: string, now: number): Steps<void> {
  const { job } = q.t;
  yield* q.exec(
    q.orm
      .update(job)
      .set({ runAt: now, payload: sql`${job.payload} - 'ciWaitReadHead'` })
      .where(
        and(
          eq(job.queue, JOB_KIND.merge),
          eq(job.status, "pending"),
          gt(job.runAt, now),
          eq(jsonField(job.payload, "itemId"), itemId),
        ),
      ),
  );
}
