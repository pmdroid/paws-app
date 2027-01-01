import {
  getItemPullRequestSteps,
  getWorkItemRepositorySteps,
  getWorkItemSteps,
  inHostQueue,
  leftHostQueueSteps,
  mayBeInHostQueue,
  maybeInHostQueueSteps,
  mergeExecutionSteps,
  parkLeasedJob,
  recordConfirmedRemoteMergeSteps,
  type Db,
  type Job,
  type JobContext,
  type LeaveQueue,
} from "../db";
import { repositoryIdOf } from "../core";
import { journalCaught } from "../journal";
import type { QueueEntry } from "../plugins";
import { acceptedCommitSteps } from "./accepted";
import { LOOK_MS, type HostOf } from "./call";
import type { MergeContext } from "./orders";
import type { MergeStep } from "./step";
import { githubQueueWatch, retryDelay, type GitHubQueueWatch } from "./wait";

const STILL_IN =
  "GitHub still has the pull request in its merge queue. Paws takes it out before it goes on.";
const NO_ANSWER =
  "GitHub doesn't say whether the pull request left its merge queue. Paws asks again before it goes on.";

/* Invariant: `queued` means that the code host may still merge it, also when it gave no answer. */
export type LeftQueue =
  | Exclude<QueueEntry, { state: "queued" }>
  | { state: "queued"; message: string };

/* Security: A code host without a merge queue says nothing about a pull request that was seen in one. */
async function askQueue(
  store: Db,
  what: "read" | "leave",
  hostOf: HostOf,
  { work, repository, number }: LeaveQueue,
  signal?: AbortSignal,
): Promise<LeftQueue> {
  const limit = AbortSignal.timeout(LOOK_MS);
  try {
    const host = hostOf(repository);
    if (host && !host.mergeQueue)
      return (await store.run((q) => maybeInHostQueueSteps(q, work, number)))
        ? { state: "queued", message: NO_ANSWER }
        : { state: "not_queued" };
    const call = { signal: signal ? AbortSignal.any([signal, limit]) : limit };
    const answer = await host?.mergeQueue?.[what]({ repository, number }, call);
    if (answer?.known)
      return answer.value.state === "queued"
        ? { state: "queued", message: STILL_IN }
        : answer.value;
  } catch (error) {
    signal?.throwIfAborted();
    journalCaught(error, "merge.askQueue", work);
  }
  return { state: "queued", message: NO_ANSWER };
}

/* Security: The only way out of the code host's merge queue. The work may go on only after an answer other than `queued`.
 * Asking twice changes nothing.
 */
export async function leaveHostQueue(
  store: Db,
  hostOf: HostOf,
  { work, repository, number }: LeaveQueue,
  signal?: AbortSignal,
): Promise<LeftQueue> {
  const call = await store.run((q) => mergeExecutionSteps(q, work));
  const left = await askQueue(store, "leave", hostOf, { work, repository, number }, signal);
  if (left.state !== "queued" && call && mayBeInHostQueue(call) && call.input.number === number)
    await store.transaction((q) => leftHostQueueSteps(q, call));
  return left;
}

type PullPlace = Readonly<{ repository: string; number: number; url: string | null }>;
export type MergedPull = PullPlace & { commit: string };

export type HostPlace = {
  /* Invariant: Whether the code host may merge the pull request by itself now. */
  readonly entered: boolean;
  /* Invariant: The commit that went in. Null when Paws doesn't know of any. */
  readonly head: string | null;
  readonly payload: Record<string, unknown>;
  /* Invariant: Null once the pull request is surely out. Until then nothing may say or do anything that needs it out.
   * `entered` says that it went in since the look.
   */
  leave(pull?: PullPlace & { entered?: boolean }): Promise<MergeStep | null>;
};

export async function hostPlace(
  { store, item, caps }: MergeContext,
  given: unknown,
  merged: (pull: MergedPull) => Promise<MergeStep>,
): Promise<HostPlace | MergeStep> {
  const { githubQueue: _, ...rest } = given as Record<string, unknown>;
  const { call, pull, bound } = await store.run(function* (q) {
    return {
      call: yield* mergeExecutionSteps(q, item.id),
      pull: yield* getItemPullRequestSteps(q, item.id),
      bound: yield* getWorkItemRepositorySteps(q, item.id),
    };
  });
  const sent = call && mayBeInHostQueue(call) ? call : null;
  let at: PullPlace | null = sent
    ? sent.input
    : pull && bound
      ? { repository: repositoryIdOf(bound), number: pull.pullNumber, url: pull.pullUrl }
      : null;
  let watch: GitHubQueueWatch | undefined = githubQueueWatch(given);
  /* Why: The job may come from another turn than the one that put the pull request in or took it out. */
  const unsure = watch?.queued ? call?.result && "left" in call.result : sent;
  if (unsure && at) {
    const { repository, number } = at;
    const found = await askQueue(store, "read", caps.hostOf, {
      ...{ work: item.id, repository, number },
    });
    if (found.state !== "queued" && sent)
      await store.transaction((q) => leftHostQueueSteps(q, sent));
    if (found.state === "merged") return merged({ ...at, commit: found.commit });
    /* Why: It was in the queue at the last look, so nobody has heard yet why it is out. */
    const news = found.state === "removed" && inHostQueue(sent);
    if (found.state !== "queued" && !news) watch = undefined;
    else if (!watch?.queued) watch = { queued: true };
  }
  return {
    get entered() {
      return watch?.queued === true;
    },
    head: sent?.input.head ?? null,
    get payload() {
      return watch ? { ...rest, githubQueue: watch } : rest;
    },
    async leave(named) {
      at = named ?? at;
      if (named?.entered && !watch?.queued) watch = { queued: true };
      if (!watch?.queued) return null;
      if (!at) throw new Error("Paws doesn't know which pull request is in the merge queue.");
      const { repository, number } = at;
      const left = await leaveHostQueue(store, caps.hostOf, { work: item.id, repository, number });
      if (left.state === "queued") {
        const { message } = left;
        return {
          ...{ kind: "wait", reason: "leaving_queue", waitReason: "leaving_queue", message },
          githubQueue: { ...watch, line: message },
        };
      }
      watch = undefined;
      return left.state === "merged" ? merged({ ...at, commit: left.commit }) : null;
    },
  };
}

/* Invariant: Never gives up, since nobody else takes the pull request out. */
export function leaveQueueHandler(store: Db, hostOf: HostOf, now: () => number) {
  return async (job: Job, { signal }: Pick<JobContext, "signal">): Promise<void> => {
    const { tries = 0, ...change } = job.payload as LeaveQueue & { tries?: number };
    const { work } = change;
    /* Why: Work that is back in the merge lane with the commit that it handed over decides there whether its pull request stays.
     * With another commit it may wait for a person, while the code host merges the old one. */
    const stays = await store.run(function* (q) {
      if ((yield* getWorkItemSteps(q, work))?.state !== "merge_queue") return false;
      const head = (yield* mergeExecutionSteps(q, work))?.input.head;
      return head !== undefined && (yield* acceptedCommitSteps(q, work, head));
    });
    if (stays) return;
    const left = await leaveHostQueue(store, hostOf, change, signal);
    if (left.state === "merged") {
      const [repositoryOwner = "", repositoryName = ""] = change.repository.split("/");
      await store.transaction(function* (q) {
        /* Why: The sweep for hand merges finishes work that waits, and it skips work with a saved merge. */
        if ((yield* getWorkItemSteps(q, work, true))?.state !== "cancelled") return;
        const call = yield* mergeExecutionSteps(q, work);
        const pull = yield* getItemPullRequestSteps(q, work);
        yield* recordConfirmedRemoteMergeSteps(q, {
          ...{ itemId: work, repositoryOwner, repositoryName, pullNumber: change.number },
          ...{
            pullUrl: call?.input.url ?? pull?.pullUrl ?? null,
            mergeSha: left.commit,
            confirmedAt: now(),
          },
        });
      });
    }
    if (left.state !== "queued") return;
    const at = now();
    const payload = { ...change, tries: tries + 1 };
    await parkLeasedJob(store, job, {
      ...{ runAt: at + retryDelay(tries), payload, attempts: 0, now: at },
    });
  };
}
