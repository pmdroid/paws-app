import { mergeWaitsSteps, clearWaitSteps } from "../db";
import { journal, journalCaught } from "../journal";
import { errorSummary, hostAddress, mergeQueueLine, sleep, type RepositoryBinding } from "../core";
import {
  askDeliverySteps,
  MERGE_EXECUTION,
  clearPullCiFailuresSteps,
  emitJobReady,
  getItemPullRequestSteps,
  getItemCandidate,
  getLinearSessionGenerationSteps,
  getWorkItemSteps,
  enqueueWorkspaceWebhookSteps,
  joinMergeQueueSteps,
  laneCiFailureTimeSteps,
  leaveMergeQueueSteps,
  markMergeQueueNotifiedSteps,
  mergeExecutionSteps,
  mergeQueuePositionSteps,
  mergeStopRequestedSteps,
  pendingChangeRequestsSteps,
  hasQueuedLinearCommentSteps,
  pendingPullCiFailuresSteps,
  pendingPullCommentsSteps,
  pullReviewCheckWaitSteps,
  rebaseReturnedForSteps,
  recordCiRoundSteps,
  recordConfirmedRemoteMergeSteps,
  recordMergeWaitMarkSteps,
  recordPullCiFailureSteps,
  recordRebaseReturnSteps,
  resetOtherLaneCiFailuresSteps,
  sawInHostQueueSteps,
  settlePullCiFailuresSteps,
  syncSteps,
  wakeMergesBehindSteps,
  wakePullReviewsSteps,
  type CiRound,
  type CiRoundCheck,
  type Db,
  type MergeCame,
  type MergeWaitMarkKind,
  type PullFeedbackWait,
  type Q,
  type Steps,
  type WorkItemRecord,
} from "../db";
import { actHere, ExecutionTaken } from "../executions";
import type { ChangeRef, CodeHost } from "../plugins";
import { LOOK_MS, PENDING_MERGE, pendingMergeOutcome, type HostOf } from "./call";
import { readReview } from "./host";
import { githubQueueLine, mergeThroughHostQueue, type QueueCache } from "./host-queue";
import type { OwnComment, PullCi, PullMergeable, Readiness } from "./readiness";
import type { StateLane } from "./result";
import { ciFixHandoff, ciFixQuestion, ciFixRoundLine, type FailedCiCheck } from "./ci-fix";
import type { RebaseConflict } from "./budget";
import { mergesAlongside } from "./batch";
import {
  askMergeHelpSteps,
  rebaseBudgetForSteps,
  type MergeAsk,
  returnToAgent,
  type MergeRestart,
  type MergeReturnReason,
} from "./returns";
import type { HostPlace } from "./leave-queue";
import type { MergeStep } from "./step";
import { UNREADABLE_REVIEW, ciWaitVerification, githubQueueWatch, type MergeWait } from "./wait";

export const REBASE_CONFLICT_INSTRUCTION =
  "The pull request no longer rebases cleanly onto main. Paws already fetched main into origin/main in your checkout. First squash this branch to one commit: note its commit subjects and Co-authored-by trailers, run `git reset --soft $(git merge-base HEAD origin/main)`, and commit once with the pull request title as the subject, the original subjects in the body and each distinct trailer kept once. Then rebase it onto origin/main without fetching again and without a merge commit, resolve every conflict so the change still does what the issue asks, and run the checks again.";
export const REBASE_CONFLICT_THOUGHT =
  "Main moved and the branch conflicts. Sent it back to the agent to rebase.";
const CI_FIX_SOURCE = {
  pull: "The pull request's own checks failed before Paws could add it to the GitHub merge queue.",
  queue:
    "GitHub's merge queue removed the pull request because a check failed on the combined commit it tested with the pull requests ahead of it. Main may have changed since this branch was made.",
};

export function reviewHold(
  store: Db,
  itemId: string,
  now: number,
  wait: PullFeedbackWait,
): Promise<MergeStep | null> {
  return store.run(function* (q): Steps<MergeStep | null> {
    if (!(yield* feedbackPendingSteps(q, itemId))) return null;
    if (!(yield* pullFeedbackPendingSteps(q, itemId)))
      return {
        kind: "wait",
        message: "A comment on the Linear issue goes to the agent before this pull request merges.",
        queued: true,
        reason: "review",
      };
    yield* wakePullReviewsSteps(q, itemId, now, wait);
    const checks = yield* pullReviewCheckWaitSteps(q, itemId);
    return {
      kind: "wait",
      message: checks
        ? `Waiting for review checks on ${checks.head.slice(0, 7)}: ${checks.names.join(", ")}.`
        : "Requested changes go back to the agent before this pull request merges.",
      queued: true,
      reason: "review",
    };
  });
}

export async function feedbackHold(
  merge: MergeContext,
  payload: unknown,
  pending?: boolean,
): Promise<MergeStep | null> {
  const { store, item, caps } = merge;
  if (!(pending ?? (await store.run((q) => feedbackPendingSteps(q, item.id))))) return null;
  const pull = await store.run((q) => getItemPullRequestSteps(q, item.id));
  const head = ciWaitVerification(payload)?.head ?? item.checkpoint?.wipCommit;
  if (pull !== null && head) await observeHeldCi(merge, { number: pull.pullNumber, head });
  if (await caps.stopped()) return { kind: "obsolete" };
  return reviewHold(store, item.id, caps.now(), await caps.feedbackWait(item));
}

export function collectCiFailure(
  merge: MergeContext,
  pullNumber: number,
  head: string,
  ci: Readiness,
): Promise<Readiness> {
  return merge.store.run((q) => collectCiFailureSteps(q, merge, pullNumber, head, ci));
}

function* collectCiFailureSteps(
  q: Q,
  { item, caps }: Pick<MergeContext, "item" | "caps">,
  pullNumber: number,
  head: string,
  ci: Readiness,
): Steps<Readiness> {
  yield* resetOtherLaneCiFailuresSteps(q, item.id, head);
  if (ci.outcome !== "ci_failed") return ci;
  const first = yield* laneCiFailureTimeSteps(q, {
    itemId: item.id,
    head,
    pullNumber,
    itemVersion: item.version,
    failedChecks: ci.failedChecks ?? [],
    checks: ci.checks ?? [],
    observedAt: caps.now(),
  });
  return ci.waitingChecks?.length && caps.now() - first < 20 * 60_000
    ? { ...ci, outcome: "pending", checks: ci.checksForWait }
    : ci;
}

export async function observeHeldCi(
  { store, item, caps }: MergeContext,
  pull: { number: number; head: string },
): Promise<void> {
  const ci = await caps.readPullCi(item, pull).catch((error: unknown): PullCi => {
    journalCaught(error, "orders.observeHeldCi.readPullCi", item.id);
    return { state: "unknown", message: "could not read GitHub CI" };
  });
  if ((await caps.stopped()) || (ci.state === "unknown" && ci.moved !== true)) return;
  const wait = await caps.feedbackWait(item);
  const enqueued = await store.transaction(function* (q): Steps<boolean> {
    const current = yield* getWorkItemSteps(q, item.id);
    if (
      current === null ||
      current.version !== item.version ||
      current.state !== "merge_queue" ||
      current.cancelRequested ||
      (yield* mergeStopRequestedSteps(q, item.id))
    )
      return false;
    yield* resetOtherLaneCiFailuresSteps(q, item.id, pull.head);
    if (ci.state === "unknown") {
      const pending = yield* pendingPullCiFailuresSteps(q, item.id);
      yield* settlePullCiFailuresSteps(q, pending, "dropped", caps.now());
      return false;
    }
    if (ci.state !== "failed") {
      yield* clearPullCiFailuresSteps(q, item.id, pull.head, caps.now());
      return false;
    }
    const collected = yield* collectCiFailureSteps(q, { item, caps }, pull.number, pull.head, {
      outcome: "ci_failed",
      message: ci.message ?? "CI failed on the candidate commit",
      failedChecks: ci.failedChecks,
      checks: ci.checks,
      waitingChecks: ci.waitingChecks,
    });
    if (collected.outcome === "pending") return false;
    const waiting = new Set(ci.waitingChecks?.map((check) => check.name));
    const recorded = yield* recordPullCiFailureSteps(
      q,
      {
        itemId: item.id,
        head: pull.head,
        pullNumber: pull.number,
        itemVersion: current.version,
        failedChecks: ci.failedChecks,
        checks: [
          ...ci.checks.map((check) =>
            waiting.has(check.name) ? { ...check, waitingForCiFix: true as const } : check,
          ),
          ...(ci.waitingChecks ?? [])
            .filter((check) => !ci.checks.some((c) => c.name === check.name))
            .map((check) => ({
              ...check,
              state: "running" as const,
              waitingForCiFix: true as const,
              startedAt: null,
              completedAt: null,
              logTail: null,
              logSource: null,
            })),
        ],
        observedAt: caps.now(),
      },
      wait,
    );
    if (recorded.observation === "recorded" && caps.feedbackNoticed)
      yield* caps.feedbackNoticed(q, item.id, caps.now());
    return recorded.enqueued;
  });
  if (enqueued) emitJobReady(store);
}

export async function mergeHeld({ store, item, caps }: MergeContext): Promise<boolean> {
  const stoppedSteps = caps.stoppedSteps;
  return (
    (!stoppedSteps && (await caps.stopped())) ||
    (await store.run(function* (q): Steps<boolean> {
      return (
        (stoppedSteps !== undefined && (yield* stoppedSteps(q))) ||
        (yield* mergeStopRequestedSteps(q, item.id)) ||
        (yield* feedbackPendingSteps(q, item.id))
      );
    }))
  );
}

export function* feedbackPendingSteps(q: Q, itemId: string): Steps<boolean> {
  return (
    (yield* pullFeedbackPendingSteps(q, itemId)) || (yield* hasQueuedLinearCommentSteps(q, itemId))
  );
}

function* pullFeedbackPendingSteps(q: Q, itemId: string): Steps<boolean> {
  if (
    (yield* pendingChangeRequestsSteps(q, itemId)).length > 0 ||
    (yield* pendingPullCommentsSteps(q, itemId)).length > 0
  )
    return true;
  const version = (yield* getWorkItemSteps(q, itemId))?.version;
  return (yield* pendingPullCiFailuresSteps(q, itemId)).some(
    (failure) => failure.itemVersion === version,
  );
}

export type MergeVoice = {
  thought(q: Q, item: WorkItemRecord, body: string, key: string): Steps<unknown>;
  status(q: Q, item: WorkItemRecord, body: string, key: string, reason?: "squash"): Steps<unknown>;
  afterPullRequest(item: WorkItemRecord, body: string, key: string): void;
  flush(): Promise<void>;
};

export type OrderCapabilities = {
  ask: MergeAsk;
  now(): number;
  stopped(): Promise<boolean>;
  stoppedSteps?(q: Q): Steps<boolean>;
  session(item: WorkItemRecord): string | null;
  fetchMain(item: WorkItemRecord): Promise<string | null>;
  ciFixAttempts(item: WorkItemRecord): Promise<number>;
  feedbackWait(item: WorkItemRecord): Promise<PullFeedbackWait>;
  feedbackNoticed?(q: Q, itemId: string, now: number): Steps<void>;
  readPullCi(item: WorkItemRecord, pull: { number: number; head: string }): Promise<PullCi>;
  ownComment?(repository: string): OwnComment;
  sleep?(ms: number): Promise<void>;
  countRead?: StateLane["countRead"];
  readPull(item: WorkItemRecord, pullNumber: number): Promise<PullMergeable | null>;
  hostOf: HostOf;
  /* Invariant: Null when the task's Linear dependencies let it merge. Otherwise the identifiers
   * of the blockers it waits for, empty when none can be named. A held task takes no place in the
   * queue.
   */
  dependencyHold(q: Q, itemId: string): Steps<readonly string[] | null>;
  mergeLane(item: WorkItemRecord): Promise<string>;
  mergeParallel?(): number;
  restart?: MergeRestart;
  voice: MergeVoice;
};

export type MergeContext = {
  store: Db;
  item: WorkItemRecord;
  caps: OrderCapabilities;
};

export type MergePull = {
  host: CodeHost;
  change: ChangeRef;
  repository: RepositoryBinding;
  pull: { number: number; url: string | null };
  head: string;
  signal: AbortSignal;
  /* Invariant: It throws when Paws may not merge now. */
  authorize?(): Promise<void>;
};

export function pullUrl(
  { owner, repo }: RepositoryBinding,
  { number, url }: { number: number; url: string | null },
): string | null {
  return url ?? hostAddress("change", { repository: `${owner}/${repo}`, number });
}

export function sendBack(
  { store, item, caps }: MergeContext,
  reason: MergeReturnReason,
  admit: (q: Q, returns: number) => Steps<boolean>,
  handoff: string,
  report: {
    thought: (attempt: number) => string;
    record: (q: Q, jobId: number, attempt: number) => Steps<void>;
    failedChecks?: readonly FailedCiCheck[];
    pullNumber?: number | null;
    conflict?: { pullNumber: number; head: string; base?: string | null };
  },
): Promise<boolean> {
  return returnToAgent(store, {
    itemId: item.id,
    reason,
    admit,
    handoff,
    now: caps.now(),
    record: report.record,
    ...(report.failedChecks ? { failedChecks: report.failedChecks } : {}),
    ...(report.pullNumber !== undefined ? { pullNumber: report.pullNumber } : {}),
    ...(report.conflict ? { conflict: { ...report.conflict, sessionId: caps.session(item) } } : {}),
    ...(caps.restart ? { restart: caps.restart } : {}),
    announce: (q, running, attempt, key) =>
      reason === "ci-failed"
        ? caps.voice.status(q, running, report.thought(attempt), key)
        : caps.voice.thought(q, running, report.thought(attempt), key),
  });
}

export function askHelp(
  { store, item, caps }: MergeContext,
  body: string,
  reason = "merge_help",
  options?: readonly string[],
): Promise<boolean> {
  return store.transaction((q) =>
    askMergeHelpSteps(q, {
      itemId: item.id,
      body,
      reason,
      ...(options ? { options } : {}),
      now: caps.now(),
      session: caps.session,
      ask: caps.ask,
    }),
  );
}

export function* ciRoundSteps(
  q: Q,
  { item, caps }: Pick<MergeContext, "item" | "caps">,
  head: string,
  checks: readonly CiRoundCheck[] | undefined,
  next: CiRound["next"],
  limit: number,
  fix: number | null,
): Steps<void> {
  const current = yield* getWorkItemSteps(q, item.id);
  yield* recordCiRoundSteps(q, {
    itemId: item.id,
    head,
    runId: current?.currentRunId ?? item.currentRunId,
    next,
    fix,
    fixLimit: limit,
    checks: [...(checks ?? [])],
    recordedAt: caps.now(),
  });
}

export function ciRoundAsync(
  merge: MergeContext,
  head: string,
  checks: readonly CiRoundCheck[] | undefined,
  next: CiRound["next"],
  limit: number,
  fix: number | null,
): Promise<void> {
  return merge.store.run((q) => ciRoundSteps(q, merge, head, checks, next, limit, fix));
}

export async function mergeQueueTurn(
  { store, item, caps }: MergeContext,
  published: MergePull,
): Promise<MergeWait | Extract<MergeStep, { kind: "returned" | "asked" }> | undefined> {
  const { repository } = published;
  const pull = { ...published.pull, head: published.head };
  const name = `${repository.owner}/${repository.repo}`;
  const held = function* (q: Q, itemId: string): Steps<boolean> {
    return (yield* caps.dependencyHold(q, itemId)) !== null;
  };
  const review = await readReview(published, published.head);
  if (await caps.stopped()) return undefined;
  if (
    review === "unreadable" &&
    (await store.run((q) => mergeQueuePositionSteps(q, item.id, held))) === null
  )
    return {
      message: UNREADABLE_REVIEW,
      waitReason: "review_unreadable",
      queued: true,
      reason: "review",
    };
  if (review === "required" || review === "changes_requested")
    return reviewWait({ store, item, caps }, review, name, pull);
  const lane = await caps.mergeLane(item);
  await store.run((q) =>
    joinMergeQueueSteps(q, {
      itemId: item.id,
      repository: name,
      lane,
      now: caps.now(),
    }),
  );
  const place = await store.run((q) => mergeQueuePositionSteps(q, item.id, held));
  if (place === null) return undefined;
  const nextId = place.nextItemId;
  const next = nextId ? await store.run((q) => getWorkItemSteps(q, nextId)) : null;
  const first = `${next?.key ?? "The task ahead"} merges first.`;
  if (
    place.notifiedPosition !== place.position &&
    (place.position > 1 || place.notifiedPosition !== null)
  ) {
    const line = mergeQueueLine(place);
    const body = place.nextItemId === null ? `${line}. Merging next.` : `${line}. ${first}`;
    await store.run((q) =>
      caps.voice.status(q, item, body, `${item.id}:merge-queue:${place.readyAt}:${place.position}`),
    );
    await store.run((q) => markMergeQueueNotifiedSteps(q, item.id, place.position));
  }
  if (place.nextItemId === null) return undefined;
  if (await mergesAlongside({ store, item, caps }, place, pull, held)) return undefined;
  await observeHeldCi({ store, item, caps }, pull);
  if (await caps.stopped()) return undefined;
  return { message: `${mergeQueueLine(place)}. ${first}`, queued: true, reason: "ahead" };
}

async function reviewWait(
  merge: MergeContext,
  review: "required" | "changes_requested",
  name: string,
  pull: { number: number; url: string | null; head: string },
): Promise<MergeWait | Extract<MergeStep, { kind: "returned" | "asked" }> | undefined> {
  const { store, item, caps } = merge;
  const prNumber = pull.number;
  await store.run(function* (q) {
    const held = (yield* mergeQueuePositionSteps(q, item.id)) !== null;
    yield* leaveMergeQueueSteps(q, item.id);
    if (held) yield* wakeMergesBehindSteps(q, caps.now());
  });
  /* Why: Reviewers do not approve a conflicting pull request, so the rebase does not wait for
   * them.
   */
  const conflict = await waitConflict(merge, pull.number, {
    for: "a review",
  });
  if (await caps.stopped()) return undefined;
  if (conflict) return conflict;
  const body =
    review === "required"
      ? `Waiting for an approving review on pull request #${prNumber}. It joins the ${name} merge queue once approved.`
      : `Changes were requested on pull request #${prNumber}. It joins the ${name} merge queue once approved.`;
  const notice = reviewWaitNotice(review, prNumber, pull.url, name);
  const key = await reviewWaitKey(store, item, caps, review, pull.head);
  caps.voice.afterPullRequest(item, notice, key);
  await observeHeldCi(merge, pull);
  if (await caps.stopped()) return undefined;
  return { message: body, queued: true, reason: "review" };
}

export async function reviewBeforeGit(
  merge: MergeContext,
  open: MergePull,
  enqueues: () => Promise<boolean>,
  leave: HostPlace["leave"],
): Promise<MergeStep | null> {
  const { repository, pull, head } = open;
  const review = await readReview(open, head);
  if (await merge.caps.stopped()) return { kind: "obsolete" };
  if (review === "unreadable" && (await enqueues()))
    return {
      kind: "wait",
      message: UNREADABLE_REVIEW,
      waitReason: "review_unreadable",
      queued: true,
      reason: "review",
    };
  if (review !== "required" && review !== "changes_requested") return null;
  const name = `${repository.owner}/${repository.repo}`;
  const still = await leave({ repository: name, ...pull });
  if (still) return still;
  const wait = await reviewWait(merge, review, name, { ...pull, head });
  if (wait === undefined) return { kind: "obsolete" };
  return "kind" in wait ? wait : { kind: "wait", ...wait };
}

export async function waitConflict(
  merge: MergeContext,
  prNumber: number,
  waiting: { for: "a review" | "CI" | "its workflow"; main?: string },
): Promise<Extract<MergeStep, { kind: "returned" | "asked" }> | null> {
  const { store, item, caps } = merge;
  const read = await caps.readPull(item, prNumber);
  if ((await caps.stopped()) || read === null || !read.open || read.merges !== "conflict")
    return null;
  const base =
    waiting.main ??
    (await caps.fetchMain(item).catch((error: unknown) => {
      journalCaught(error, "orders.waitConflict.fetchMain", item.id);
      return null;
    }));
  if ((await caps.stopped()) || base === null) return null;
  if (await store.run((q) => rebaseReturnedForSteps(q, item.id, read.head, base))) return null;
  const conflict: RebaseConflict = { base, files: null };
  const found = `item ${item.key} pull request #${prNumber} at ${read.head.slice(0, 7)} conflicts with main while it waits for ${waiting.for}`;
  if (
    await sendBack(
      merge,
      "rebase-conflict",
      function* (q) {
        return (yield* rebaseBudgetForSteps(q, item.id, conflict, caps.now())).allowed;
      },
      REBASE_CONFLICT_INSTRUCTION,
      {
        thought: () => REBASE_CONFLICT_THOUGHT,
        conflict: { pullNumber: prNumber, head: read.head, base },
        record: (q, jobId) =>
          recordRebaseReturnSteps(q, {
            itemId: item.id,
            jobId,
            candidate: read.head,
            reason: "merge",
            ...conflict,
            recordedAt: caps.now(),
          }),
      },
    )
  ) {
    journal(`${found}: sent back to the agent to rebase`);
    return { kind: "returned" };
  }
  const budget = await store.run((q) => rebaseBudgetForSteps(q, item.id, conflict, caps.now()));
  if (
    budget.allowed ||
    !(await askHelp(
      merge,
      `${budget.message} Reply with guidance to continue, or stop the task.`,
      "rebase_budget_spent",
    ))
  )
    return null;
  journal(`${found}: the rebase budget is spent, asked for guidance`);
  await caps.voice.flush();
  return { kind: "asked" };
}

function reviewWaitNotice(
  review: "required" | "changes_requested",
  prNumber: number,
  url: string | null,
  repository: string,
): string {
  const pull = url === null ? `pull request #${prNumber}` : `[pull request #${prNumber}](${url})`;
  return review === "required"
    ? `Waiting for an approving review on ${pull}. It joins the ${repository} merge queue once approved.`
    : `Changes were requested on ${pull}. Paws collects the review feedback before the next fix turn, and the pull request joins the ${repository} merge queue once approved.`;
}

async function reviewWaitKey(
  store: Db,
  item: WorkItemRecord,
  caps: OrderCapabilities,
  review: string,
  head: string,
): Promise<string> {
  const session = caps.session(item);
  const generation =
    session === null ? 0 : await store.run((q) => getLinearSessionGenerationSteps(q, session));
  return `merge-review:${item.id}:${generation}:${review}:${head}`;
}

export async function mergeThroughGitHubQueue(
  merge: MergeContext,
  payload: unknown,
  published: MergePull,
  /* Security: Throws in the transaction that starts the call when the pull request may not go in any more. */
  mayEnter: (q: Q) => Steps<void>,
  leave: HostPlace["leave"],
  cache?: QueueCache,
): Promise<MergeStep | "no_queue"> {
  const { store, item, caps } = merge;
  const { repository, pull, head } = published;
  const name = `${repository.owner}/${repository.repo}`;
  await store.run((q) => resetOtherLaneCiFailuresSteps(q, item.id, head));
  const watch = githubQueueWatch(payload) ?? { queued: false };
  const { host, change, signal, authorize } = published;
  const lane: StateLane = {
    host,
    change,
    ...(authorize ? { authorize } : {}),
    ...(caps.ownComment ? { ownComment: caps.ownComment(name) } : {}),
    ...(caps.countRead ? { countRead: caps.countRead } : {}),
    publishedAt: async (commit) => {
      const candidate = await getItemCandidate(store, item.id);
      return candidate?.sha === commit ? candidate.recordedAt : null;
    },
    isCancelled: () => mergeHeld(merge),
    sleep: caps.sleep ?? sleep,
    now: caps.now,
    signal,
  };
  let sent = false;
  const entry = {
    ...{ itemId: item.id, repository: name, number: pull.number, url: pull.url, head },
    queue: true as const,
  };
  const act = actHere(store, caps, (q) => askDeliverySteps(q, MERGE_EXECUTION, entry, caps.now()));
  const unknown = (reason: string) => act.end({ later: caps.now() + LOOK_MS, reason });
  const before = await store.run((q) => mergeExecutionSteps(q, item.id));
  const result = await mergeThroughHostQueue(lane, head, {
    queued: watch.queued,
    ...(cache ? { cache } : {}),
    beforeEnqueue: async () => {
      sent = true;
      return act.begin(function* (q) {
        yield* mayEnter(q);
        yield* enqueueWorkspaceWebhookSteps(q, {
          type: "pull_request.ready",
          itemId: item.id,
          url: pullUrl(repository, pull),
          pullNumber: pull.number,
          head,
          now: caps.now(),
        });
      });
    },
  }).catch(async (error: unknown) => {
    await unknown(errorSummary(error));
    if (error instanceof ExecutionTaken) return null;
    throw error;
  });
  if (!result) return pendingMergeOutcome();
  const lost = sent && result.outcome === "unreadable";
  let late = false;
  if (lost) await unknown(PENDING_MERGE);
  else {
    const { outcome } = result;
    const merged = outcome === "merged";
    const came: MergeCame = merged ? { merged, commit: result.sha } : { merged, outcome };
    await act.end({ result: came });
    if (outcome === "queued" && !sent)
      late = !(await store.transaction((q) => sawInHostQueueSteps(q, entry, before, caps.now())));
  }
  if (result.outcome === "merged") {
    await store.transaction(function* (q) {
      const state = (yield* getWorkItemSteps(q, item.id, true))?.state;
      if (state !== "merge_queue" && state !== "cancelled") return;
      yield* recordConfirmedRemoteMergeSteps(q, {
        itemId: item.id,
        repositoryOwner: repository.owner,
        repositoryName: repository.repo,
        pullNumber: pull.number,
        pullUrl: pull.url,
        mergeSha: result.sha,
        confirmedAt: caps.now(),
      });
    });
  }
  if (await caps.stopped()) return { kind: "obsolete" };
  if (lost || late) return pendingMergeOutcome();
  if (
    (result.outcome === "queued" || result.outcome === "merged") &&
    (await store.run((q) => mergeWaitsSteps(q, [item.id]))).get(item.id)?.reason === "github_review"
  ) {
    await markMergeWait(store, item.id, head, "review_ended", caps.now());
    await store.transaction((q) => clearWaitSteps(q, item.id, "github_review", caps.now()));
  }
  /* Why: Paws can also learn from a look that the pull request is in the queue. */
  const joined = watch.position === undefined;
  if (result.outcome === "queued" && joined)
    await markMergeWait(store, item.id, head, "enqueued", caps.now());
  /* Invariant: The review job may take the pull request out of GitHub's queue meanwhile; that
   * removal is the review's, not a person's or a failed check's.
   */
  if (result.outcome !== "merged") {
    const held = await reviewHold(store, item.id, caps.now(), await caps.feedbackWait(item));
    if (held) {
      const entered = result.outcome === "queued";
      return (await leave({ repository: name, ...pull, entered })) ?? held;
    }
  }
  switch (result.outcome) {
    case "no_queue":
      await store.run((q) =>
        caps.voice.status(
          q,
          item,
          `${result.message} Paws merges the pull request itself when its CI is green.`,
          `${item.id}:github-queue:none:${head}`,
        ),
      );
      return "no_queue";
    case "checks_pending":
    case "unreadable": {
      const { outcome: _outcome, ...wait } = result;
      return { kind: "wait", ...wait, head, reason: "ci", githubQueue: watch };
    }
    case "queued": {
      const line = githubQueueLine(name, result.position);
      if (joined)
        await store.run((q) =>
          caps.voice.status(
            q,
            item,
            `Added ${pull.url ?? `pull request #${pull.number}`} to the GitHub merge queue. ${line}`,
            `${item.id}:github-queue:added:${head}`,
          ),
        );
      else if (watch.position !== result.position)
        await store.run((q) =>
          caps.voice.status(q, item, line, `${item.id}:github-queue:${head}:${result.position}`),
        );
      await caps.voice.flush();
      return {
        kind: "wait",
        message: line,
        head,
        reason: (result.position ?? 1) > 1 ? "ahead" : "ci",
        githubQueue: { queued: true, position: result.position, state: "queued", line },
      };
    }
    case "merged":
      return { kind: "merged" };
    case "ci_failed": {
      const ci = await collectCiFailure(merge, pull.number, head, result.readiness);
      if (ci.outcome === "pending")
        return {
          kind: "wait",
          reason: "ci",
          message: ci.message,
          head,
          githubQueue: watch,
          ...(ci.checks ? { checks: ci.checks } : {}),
        };
      return githubQueueCiFailed(
        merge,
        head,
        result.failedChecks,
        pull,
        CI_FIX_SOURCE.pull,
        ci.waitingChecks,
      );
    }
    case "removed": {
      const { removal } = result;
      const why = removal.reason ? ` (${removal.reason})` : "";
      if (removal.cause === "failed")
        return githubQueueCiFailed(
          merge,
          head,
          [{ name: removal.reason || "merge queue checks", url: pull.url }],
          pull,
          CI_FIX_SOURCE.queue,
        );
      if (removal.cause === "conflict")
        return githubQueueConflict(
          merge,
          published,
          `GitHub's merge queue removed the pull request for a conflict${why}.`,
        );
      return askGitHubQueueRemoval(
        merge,
        `Someone removed ${pull.url ?? `pull request #${pull.number}`} from the ${name} GitHub merge queue${why}.`,
      );
    }
    case "conflict":
      return githubQueueConflict(merge, published, `${result.message}.`);
    case "review":
      return waitForGitHubReview(merge, published, {
        said: result.message,
        wait: result.message,
      });
    case "closed":
      return askGitHubQueueRemoval(
        merge,
        `${pull.url ?? `Pull request #${pull.number}`} was closed on GitHub while it waited for the ${name} merge queue.`,
      );
    case "blocked": {
      const review = reviewRefusal(result.message);
      if (review) return waitForGitHubReview(merge, published, review);
      return { kind: "failed", reason: "merge", message: result.message };
    }
    case "sha_moved":
      return { kind: "failed", reason: "merge", message: result.message };
  }
}

async function githubQueueConflict(
  merge: MergeContext,
  { pull, head }: MergePull,
  found: string,
): Promise<MergeStep> {
  const { store, item, caps } = merge;
  const base = await caps.fetchMain(item).catch((caughtError1) => {
    journalCaught(caughtError1, "orders.githubQueueConflict.fetchMain", item.id);
    return null;
  });
  const conflict: RebaseConflict = { base, files: null };
  const budget = await store.run((q) => rebaseBudgetForSteps(q, item.id, conflict, caps.now()));
  if (
    base !== null &&
    (await sendBack(
      merge,
      "rebase-conflict",
      function* (q) {
        return (yield* rebaseBudgetForSteps(q, item.id, conflict, caps.now())).allowed;
      },
      REBASE_CONFLICT_INSTRUCTION,
      {
        thought: () => `${found} Sent it back to the agent to rebase.`,
        conflict: { pullNumber: pull.number, head, base },
        record: (q, jobId) =>
          recordRebaseReturnSteps(q, {
            itemId: item.id,
            jobId,
            candidate: head,
            reason: "github_queue",
            ...conflict,
            recordedAt: caps.now(),
          }),
      },
    ))
  )
    return { kind: "returned" };
  const message = `${found}${budget.allowed ? "" : ` ${budget.message}`}`;
  if (
    await askHelp(
      merge,
      `${message} Reply with guidance to continue, or stop the task.`,
      budget.allowed ? "merge_help" : "rebase_budget_spent",
    )
  ) {
    await caps.voice.flush();
    return { kind: "asked" };
  }
  return { kind: "failed", reason: "merge", message };
}

async function markMergeWait(
  store: Db,
  itemId: string,
  head: string,
  kind: MergeWaitMarkKind,
  at: number,
): Promise<void> {
  try {
    await store.run((q) => recordMergeWaitMarkSteps(q, { itemId, head, kind, at }));
  } catch (error) {
    journalCaught(error, "merge.markMergeWait", itemId);
  }
}

const REVIEW_REFUSAL =
  /\b(?:code owners? review|approving reviews?|reviews? (?:is |are )?required|changes (?:were |are )?requested)\b/i;

function reviewRefusal(message: string): { said: string; wait: string } | null {
  const said = message
    .replace(/^.*?merge queue:\s*/i, "")
    .replace(/^pull request\s+/i, "")
    .trim();
  if (!REVIEW_REFUSAL.test(said)) return null;
  const owners = /waiting on (code owners? review from .+?)\.?$/i.exec(said);
  return { said, wait: owners ? `Waiting for ${owners[1]}.` : `Waiting for a review: ${said}` };
}

async function waitForGitHubReview(
  merge: MergeContext,
  published: MergePull,
  review: { said: string; wait: string },
): Promise<MergeStep> {
  const { store, item, caps } = merge;
  const { repository, pull, head } = published;
  const name = `${repository.owner}/${repository.repo}`;
  const link = pull.url ?? `pull request #${pull.number}`;

  const message = `${review.wait} Paws adds ${link} to the ${name} GitHub merge queue once it is approved.`;
  await store.run((q) =>
    caps.voice.status(q, item, message, `${item.id}:github-queue:review:${head}`),
  );
  await caps.voice.flush();
  return {
    kind: "wait",
    reason: "review",
    message,
    head,
    githubQueue: { queued: false },
    githubReview: { link, said: review.said },
  };
}

async function githubQueueCiFailed(
  merge: MergeContext,
  head: string,
  checks: readonly FailedCiCheck[],
  pull: { number: number; url: string | null },
  source: string,
  running: readonly FailedCiCheck[] = [],
): Promise<MergeStep> {
  const limit = await merge.caps.ciFixAttempts(merge.item);
  const failed = checks.map((check) => ({
    name: check.name,
    state: "failed" as const,
    url: check.url,
    startedAt: null,
    completedAt: null,
    logTail: check.logTail ?? null,
    logSource: null,
  }));
  if (
    await sendBack(
      merge,
      "ci-failed",
      (_q, fixes) => syncSteps(() => fixes < limit),
      `${source}\n\n${ciFixHandoff(checks, running)}`,
      {
        thought: (attempt) => ciFixRoundLine(checks, attempt, limit),
        record: (q, _, attempt) => ciRoundSteps(q, merge, head, failed, "agent", limit, attempt),
        failedChecks: checks,
        pullNumber: pull.number,
      },
    )
  )
    return { kind: "returned" };
  if (await askHelp(merge, ciFixQuestion(checks, limit, pull.url), "budget_spent")) {
    await merge.caps.voice.flush();
    return { kind: "asked" };
  }
  return {
    kind: "failed",
    reason: "merge",
    message: `CI failed: ${checks.map((check) => check.name).join(", ")}`,
  };
}

async function askGitHubQueueRemoval(merge: MergeContext, what: string): Promise<MergeStep> {
  const body = [
    what,
    "",
    "What should Paws do? Reply with what to change, and the agent works on it. Paws adds the pull request to the merge queue again after Closeout accepts the change. To leave it as it is, stop the task.",
  ].join("\n");
  if (await askHelp(merge, body)) {
    await merge.caps.voice.flush();
    return { kind: "asked" };
  }
  return { kind: "failed", reason: "merge", message: what };
}
