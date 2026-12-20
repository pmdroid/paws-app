import { journal, journalCaught } from "../journal";
import { mergeQueueLine, type RepositoryBinding } from "../core";
import {
  artifactPublicationReadySteps,
  clearPullCiFailuresSteps,
  emitJobReady,
  getItemPullRequestSteps,
  getLinearSessionGenerationSteps,
  getWorkItemSteps,
  enqueueWorkspaceWebhookSteps,
  joinMergeQueueSteps,
  laneCiFailureTimeSteps,
  leaveMergeQueueSteps,
  markMergeQueueNotifiedSteps,
  mergeQueuePositionSteps,
  mergeStopRequestedSteps,
  pendingChangeRequestsSteps,
  pendingLinearCommentsSteps,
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
  settlePullCiFailuresSteps,
  syncSteps,
  wakeMergesBehindSteps,
  wakePullReviewsSteps,
  type CiRound,
  type CiRoundCheck,
  type Db,
  type MergeWaitMarkKind,
  type PullFeedbackWait,
  type Q,
  type Steps,
  type WorkItemRecord,
} from "../db";
import {
  githubQueueLine,
  githubQueueMerge,
  type GitHubQueueMergeInput,
  readPullReview,
  type GitHubBinding,
  type OwnComment,
  type Readiness,
  type PullCi,
  type PullMergeable,
} from "../github";
import { ciFixHandoff, ciFixQuestion, ciFixRoundLine, type FailedCiCheck } from "./ci-fix";
import type { RebaseConflict } from "./budget";
import { MERGE_REVIEW_REASON } from "./merge-denied";
import { mergesAlongside } from "./batch";
import {
  askMergeHelpSteps,
  rebaseBudgetForSteps,
  type MergeAsk,
  returnToAgent,
  type MergeRestart,
  type MergeReturnReason,
} from "./returns";
import type { MergeStep } from "./step";
import {
  GITHUB_REVIEW_ASK_AFTER_MS,
  ciWaitVerification,
  githubQueueWatch,
  type GitHubQueueWatch,
  type MergeWait,
} from "./wait";

export const REBASE_CONFLICT_INSTRUCTION =
  "The pull request no longer rebases cleanly onto main. Paws already fetched main into origin/main in your checkout. First squash this branch to one commit: note its commit subjects and Co-authored-by trailers, run `git reset --soft $(git merge-base HEAD origin/main)`, and commit once with the pull request title as the subject, the original subjects in the body and each distinct trailer kept once. Then rebase it onto origin/main without fetching again and without a merge commit, resolve every conflict so the change still does what the issue asks, and run the checks again.";
export const REBASE_CONFLICT_THOUGHT =
  "Main moved and the branch conflicts. Sent it back to the agent to rebase.";
const CI_FIX_SOURCE = {
  pull: "The pull request's own checks failed before Paws could add it to the GitHub merge queue.",
  queue:
    "GitHub's merge queue removed the pull request because a check failed on the combined commit it tested with the pull requests ahead of it. Main may have changed since this branch was made.",
};

/**
 * A changes-requested review or a pull request comment that has not reached the agent yet holds
 * the merge. Checked before the merge work and again, synchronously, right before the squash or
 * enqueue call ({@link mergeHeld}): webhook ingestion runs on the same thread, so feedback
 * recorded before that call always wins.
 */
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

/** All merge paths use the same durable first-failure window, including fresh squash reads. */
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

/** Whether the merge call must not be made now: stopped, artifacts missing, or a review pending. */
export async function mergeHeld({ store, item, caps }: MergeContext): Promise<boolean> {
  const stoppedSteps = caps.stoppedSteps;
  return (
    (!stoppedSteps && (await caps.stopped())) ||
    (await store.run(function* (q): Steps<boolean> {
      return (
        (stoppedSteps !== undefined && (yield* stoppedSteps(q))) ||
        (yield* mergeStopRequestedSteps(q, item.id)) ||
        !(yield* artifactPublicationReadySteps(q, item.id)) ||
        (yield* feedbackPendingSteps(q, item.id))
      );
    }))
  );
}

export function* feedbackPendingSteps(q: Q, itemId: string): Steps<boolean> {
  return (
    (yield* pullFeedbackPendingSteps(q, itemId)) ||
    (yield* pendingLinearCommentsSteps(q, itemId)).length > 0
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
  /** Fetch main into the item's worktree. Main's commit, or null without a worktree. */
  fetchMain(item: WorkItemRecord): Promise<string | null>;
  ciFixAttempts(item: WorkItemRecord): Promise<number>;
  /** The comment wait of the item's repository. */
  feedbackWait(item: WorkItemRecord): Promise<PullFeedbackWait>;
  feedbackNoticed?(q: Q, itemId: string, now: number): Steps<void>;
  readPullCi(item: WorkItemRecord, pull: { number: number; head: string }): Promise<PullCi>;
  ownComment?(repository: string): OwnComment;
  /** GitHub's `mergeable` for the item's pull request, read again while GitHub computes it. */
  readPull(item: WorkItemRecord, pullNumber: number): Promise<PullMergeable | null>;
  /**
   * Null when the task's Linear dependencies let it merge. Otherwise the identifiers of the
   * blockers it waits for, empty when none can be named. A held task takes no place in the queue.
   */
  dependencyHold(q: Q, itemId: string): Steps<readonly string[] | null>;
  /**
   * The merge-queue lane the task joins in its repository, from `mergeLaneKey`: `''` for the
   * repository-wide lane.
   */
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
  github: GitHubBinding;
  repository: RepositoryBinding;
  pull: { number: number; url: string | null };
  head: string;
  signal: AbortSignal;
};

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
  keepState = false,
): Promise<boolean> {
  return store.transaction((q) =>
    askMergeHelpSteps(q, {
      itemId: item.id,
      body,
      reason,
      ...(options ? { options } : {}),
      ...(keepState ? { keepState } : {}),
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

/** {@link ciRound} on the store, for a caller outside a synchronous transaction. */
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
  repository: { owner: string; repo: string },
  github: GitHubBinding,
  pull: { number: number; url: string | null; head: string },
): Promise<MergeWait | Extract<MergeStep, { kind: "returned" | "asked" }> | undefined> {
  const prNumber = pull.number;
  const name = `${repository.owner}/${repository.repo}`;
  const held = function* (q: Q, itemId: string): Steps<boolean> {
    return (yield* caps.dependencyHold(q, itemId)) !== null;
  };
  const review = await readPullReview({
    client: github.client,
    owner: repository.owner,
    repo: repository.repo,
    prNumber,
    ...credentials(github),
  });
  if (await caps.stopped()) return undefined;
  if (
    review === "unreadable" &&
    (await store.run((q) => mergeQueuePositionSteps(q, item.id, held))) === null
  )
    return {
      message: "Could not read the pull request's reviews.",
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
  // A busy task ahead keeps its place but does not hold the lane: the first ready task moves.
  const nextId = place.nextItemId;
  const next = nextId ? await store.run((q) => getWorkItemSteps(q, nextId)) : null;
  const first = `${next?.linearIdentifier ?? "The task ahead"} merges first.`;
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
  // Reviewers do not approve a conflicting pull request, so the rebase does not wait for them.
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
): Promise<MergeStep | null> {
  const { repository, github, pull, head } = open;
  const review = await readPullReview({
    client: github.client,
    owner: repository.owner,
    repo: repository.repo,
    prNumber: pull.number,
    ...credentials(github),
  });
  if (await merge.caps.stopped()) return { kind: "obsolete" };
  if (review !== "required" && review !== "changes_requested") return null;
  const name = `${repository.owner}/${repository.repo}`;
  const wait = await reviewWait(merge, review, name, { ...pull, head });
  if (wait === undefined) return { kind: "obsolete" };
  return "kind" in wait ? wait : { kind: "wait", ...wait };
}

/**
 * A pull request waiting for a review or for CI that no longer merges into main goes back to
 * rebase, through the lane's conflict return and rebase budget; with the budget spent Paws asks.
 * GitHub runs no CI on a conflicting pull request, so a CI wait would never end. Null when it
 * merges cleanly, GitHub has not computed `mergeable`, or this head already went back once for this main.
 */
export async function waitConflict(
  merge: MergeContext,
  prNumber: number,
  waiting: { for: "a review" | "CI"; main?: string },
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
  const found = `item ${item.linearIdentifier} pull request #${prNumber} at ${read.head.slice(0, 7)} conflicts with main while it waits for ${waiting.for}`;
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
  queueCache?: GitHubQueueMergeInput["queueCache"],
): Promise<MergeStep | "no_queue"> {
  const { store, item, caps } = merge;
  const { repository, github, pull, head } = published;
  const name = `${repository.owner}/${repository.repo}`;
  await store.run((q) => resetOtherLaneCiFailuresSteps(q, item.id, head));
  const watch = githubQueueWatch(payload) ?? { queued: false };
  const result = await githubQueueMerge({
    owner: repository.owner,
    repo: repository.repo,
    prNumber: pull.number,
    head,
    client: github.client,
    ...(caps.ownComment ? { ownComment: caps.ownComment(name) } : {}),
    appId: github.appId,
    installationId: github.installationId,
    privateKeyPem: github.privateKeyPem,
    ...(github.tokenProvider ? { tokenProvider: github.tokenProvider } : {}),
    queued: watch.queued,
    ...(queueCache ? { queueCache } : {}),
    isCancelled: () => mergeHeld(merge),
    beforeEnqueue: () =>
      store.transaction((q) =>
        enqueueWorkspaceWebhookSteps(q, {
          type: "pull_request.ready",
          itemId: item.id,
          url:
            pull.url ??
            `https://github.com/${repository.owner}/${repository.repo}/pull/${pull.number}`,
          pullNumber: pull.number,
          head,
          now: caps.now(),
        }),
      ),
    signal: published.signal,
  });
  if (await caps.stopped()) return { kind: "obsolete" };
  if (
    watch.reviewSince !== undefined &&
    (result.outcome === "queued" || result.outcome === "merged")
  )
    await markMergeWait(store, item.id, head, "review_ended", caps.now());
  if (result.outcome === "queued" && !watch.queued)
    await markMergeWait(store, item.id, head, "enqueued", caps.now());
  // The review job may take the pull request out of GitHub's queue meanwhile; that removal is
  // the review's, not a person's or a failed check's.
  if (result.outcome !== "merged") {
    const held = await reviewHold(store, item.id, caps.now(), await caps.feedbackWait(item));
    if (held) return held;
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
    case "unreadable":
      return {
        kind: "wait",
        message: result.message,
        head,
        reason: "ci",
        githubQueue: watch,
        ...(result.outcome === "checks_pending" && result.checks ? { checks: result.checks } : {}),
      };
    case "queued": {
      const line = githubQueueLine(name, result.position, result.state);
      if (!watch.queued)
        await store.run((q) =>
          caps.voice.status(
            q,
            item,
            `Added ${pull.url ?? `pull request #${pull.number}`} to the GitHub merge queue. ${line}`,
            `${item.id}:github-queue:added:${head}`,
          ),
        );
      else if (watch.position !== result.position || watch.state !== result.state)
        await store.run((q) =>
          caps.voice.status(
            q,
            item,
            line,
            `${item.id}:github-queue:${head}:${result.position}:${result.state}`,
          ),
        );
      await caps.voice.flush();
      return {
        kind: "wait",
        message: line,
        head,
        reason: (result.position ?? 1) > 1 ? "ahead" : "ci",
        githubQueue: { queued: true, position: result.position, state: result.state, line },
      };
    }
    case "merged":
      await store.transaction((q) =>
        recordConfirmedRemoteMergeSteps(q, {
          itemId: item.id,
          repositoryOwner: repository.owner,
          repositoryName: repository.repo,
          pullNumber: pull.number,
          pullUrl: pull.url,
          mergeSha: result.sha,
          confirmedAt: caps.now(),
        }),
      );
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
      if (removal.cause === "conflict") {
        const base = await caps.fetchMain(item).catch((caughtError1) => {
          journalCaught(caughtError1, "orders.mergeThroughGitHubQueue.fetchMain", item?.id);
          return null;
        });
        const conflict: RebaseConflict = { base, files: null };
        const budget = await store.run((q) =>
          rebaseBudgetForSteps(q, item.id, conflict, caps.now()),
        );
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
              thought: () =>
                `GitHub's merge queue removed the pull request for a conflict${why}. Sent it back to the agent to rebase.`,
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
        const message = `GitHub's merge queue removed the pull request for a conflict${why}.${budget.allowed ? "" : ` ${budget.message}`}`;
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
      return askGitHubQueueRemoval(
        merge,
        `${removal.actor ? `@${removal.actor}` : "Someone"} removed ${pull.url ?? `pull request #${pull.number}`} from the ${name} GitHub merge queue${why}.`,
      );
    }
    case "closed":
      return askGitHubQueueRemoval(
        merge,
        `${pull.url ?? `Pull request #${pull.number}`} was closed on GitHub while it waited for the ${name} merge queue.`,
      );
    case "blocked": {
      const review = reviewRefusal(result.message);
      if (review) return waitForGitHubReview(merge, published, watch, review);
      return { kind: "failed", reason: "merge", message: result.message };
    }
    case "sha_moved":
      return { kind: "failed", reason: "merge", message: result.message };
  }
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
  watch: GitHubQueueWatch,
  review: { said: string; wait: string },
): Promise<MergeStep> {
  const { store, item, caps } = merge;
  const { repository, pull, head } = published;
  const name = `${repository.owner}/${repository.repo}`;
  const link = pull.url ?? `pull request #${pull.number}`;
  const since = watch.reviewSince ?? caps.now();
  await markMergeWait(store, item.id, head, "review_started", since);
  const message = `${review.wait} Paws adds ${link} to the ${name} GitHub merge queue once it is approved.`;
  await store.run((q) =>
    caps.voice.status(q, item, message, `${item.id}:github-queue:review:${head}`),
  );
  let asked = watch.reviewAsked === true;
  if (!asked && caps.now() - since >= GITHUB_REVIEW_ASK_AFTER_MS)
    asked = await askHelp(
      merge,
      [
        `${link} has waited 24 hours for a review before it can join the ${name} GitHub merge queue.`,
        `GitHub says: ${review.said}`,
        "Paws keeps waiting and adds it to the queue once it is approved. Reply with guidance to send the task back to its agent, or stop the task.",
      ].join("\n\n"),
      MERGE_REVIEW_REASON,
      undefined,
      true,
    );
  await caps.voice.flush();
  return {
    kind: "wait",
    reason: "review",
    message,
    head,
    githubQueue: { queued: false, reviewSince: since, ...(asked ? { reviewAsked: true } : {}) },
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

function credentials(
  github: GitHubBinding,
):
  | { tokenProvider: NonNullable<GitHubBinding["tokenProvider"]> }
  | { appId: string; installationId: string; privateKeyPem: string } {
  if (github.tokenProvider) return { tokenProvider: github.tokenProvider };
  return {
    appId: github.appId,
    installationId: github.installationId,
    privateKeyPem: github.privateKeyPem,
  };
}
