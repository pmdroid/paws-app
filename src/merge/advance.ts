import type { PolicyDigests } from "../closeout-spec";
import { errorSummary, JOB_KIND, sleep, type SubIssueDraft } from "../core";
import {
  applyWorkItemEventSteps,
  mergeStopRequestedSteps,
  carriedAcceptForSteps,
  closeoutPolicyDigestsSteps,
  completeMergedItemSteps,
  countMergeDenialsSteps,
  emitJobReady,
  enqueueJobOnceSteps,
  enqueueWorkspaceWebhookSteps,
  fixRoundsSteps,
  getConfirmedRemoteMergeSteps,
  getWorkItemSteps,
  personMergeRequiredSteps,
  ciRerunLimitReachedSteps,
  leaveMergeQueueSteps,
  MERGE_DENIED_REASON,
  askDeliverySteps,
  isOpenExecution,
  MERGE_EXECUTION,
  mergeCallInFlightSteps,
  mergeExecutionSteps,
  recordCarriedAcceptSteps,
  recordConfirmedRemoteMergeSteps,
  recordRebaseReturnSteps,
  seeMergeSteps,
  syncSteps,
  type ConfirmedRemoteMerge,
  type Db,
  type MergeCame,
  type MergeExecution,
  type TaskMergeSettings,
  type Q,
  type Steps,
  type WorkItemRecord,
  getItemCandidate,
  clearWaitSteps,
  outsideOriginSteps,
  recordItemCandidateSteps,
  wakeMergesBehindSteps,
} from "../db";
import { actHere, ExecutionTaken, lookHere } from "../executions";
import { journal, journalCaught } from "../journal";
import type { UpdateBranchResult } from "../plugins";
import { rerunItemCi } from "./ci-rerun";
import { proveFailedCi } from "./ci-proof";
import { ciFixHandoff, ciFixQuestion, ciFixRoundLine } from "./ci-fix";
import {
  MERGE_DENIAL_LIMIT,
  RETRY_MERGE,
  mergeDeniedQuestion,
  refusedForPendingCheck,
} from "./merge-denied";
import type { MergeFacts, RiskApproval } from "./mergeable";
import {
  collectCiFailure,
  REBASE_CONFLICT_INSTRUCTION,
  REBASE_CONFLICT_THOUGHT,
  askHelp,
  ciRoundAsync,
  ciRoundSteps,
  feedbackHold,
  feedbackPendingSteps,
  mergeHeld,
  mergeQueueTurn,
  mergeThroughGitHubQueue,
  reviewBeforeGit,
  reviewHold,
  sendBack,
  waitConflict,
  type MergeContext,
  type MergePull,
  type OrderCapabilities,
  pullUrl,
} from "./orders";
import type { RebaseConflict } from "./budget";
import {
  baseHasMergeQueue,
  baseQueueCache,
  forgetRequiredQueue,
  refusedForMergeQueue,
  requireBaseQueue,
} from "./base-queue";
import { acceptedCommitSteps } from "./accepted";
import { recordLaneMerge } from "./batch";
import { LOOK_MS, mergeKind, PENDING_MERGE, pendingMergeOutcome } from "./call";
import { cancelled, mergeOnHost, readLaneFacts } from "./host";
import { hostPlace, type HostPlace, type MergedPull } from "./leave-queue";
import { mainMoved as checkQueueBehind } from "./queue-conflicts";
import {
  MergeCallError,
  type CiRerunClaims,
  type CiRerunResult,
  type LaneGit,
  type MergeLane,
  type PullFacts,
  type RebaseResult,
} from "./result";
import { askMergeHelpSteps, rebaseBudgetForSteps } from "./returns";
import {
  laneTurn,
  serialMergeStep,
  type LaneTurn,
  type MergeStep,
  type SerialMergeStep,
} from "./step";
import { CommitMoved, FlowHolds, flowHolds, flowMergeWait, flowWait, mayGoOn } from "./flow-wait";
import { githubQueueWatch } from "./wait";

export type MergePublication = MergePull & {
  worktree: string;
  branch: string;
  summary: string;
  commit: { title: string; message: string };
  git(run: Pick<MergeLane, "isCancelled" | "sleep">): LaneGit;
  /* Why: Paws starts only the CI runs that it proved, or the cancelled ones. */
  rerunCi(
    head: string,
    runs: readonly number[] | "cancelled",
    claims: CiRerunClaims,
  ): Promise<CiRerunResult>;
  /* Invariant: True only when every one of these runs failed before it ran repository code. */
  infrastructureFailure(head: string, runs: readonly number[]): Promise<boolean>;
};

export type RunnerRebase =
  | { outcome: "rebased"; head: string }
  | { outcome: "conflict"; files: string[] }
  | { outcome: "failed"; reason: string };

export type MainPolicyUnreadable = {
  ok: false;
  message: string;
  path: string;
  main: string;
  commit: string | null;
};

export type MergeResultPolicyError = { error: string; reference: string };

export type PolicyRead = PolicyDigests | MainPolicyUnreadable | null;

export type MergeCapabilities = OrderCapabilities & {
  syncPullComments?(item: WorkItemRecord, published: MergePublication): Promise<boolean>;
  runnerRebase?(
    item: WorkItemRecord,
    heads: { head: string; main: string },
    signal: AbortSignal,
  ): Promise<RunnerRebase>;
  publish(item: WorkItemRecord): Promise<MergePublication | MergeStep>;
  openPull?(item: WorkItemRecord): Promise<MergePull | null>;
  settings(item: WorkItemRecord, signal: AbortSignal): Promise<TaskMergeSettings>;
  policyDigests(item: WorkItemRecord, worktree: string): Promise<PolicyRead>;
  holdForPolicy?(
    item: WorkItemRecord,
    repository: string,
    unreadable: MainPolicyUnreadable,
  ): Promise<string>;
  policyLoads?(repository: string): Promise<void>;
  mergeResultPolicy?(
    item: WorkItemRecord,
    worktree: string,
    heads: { base: string; head: string },
  ): MergeResultPolicyError | undefined | Promise<MergeResultPolicyError | undefined>;
  repositoryConfigError?(
    item: WorkItemRecord,
    worktree: string,
    heads: { base: string; head: string },
  ): Promise<string | undefined>;
  packages(repository: string): Promise<string[]>;
  mirrorsOff?(): boolean;
  assertReady(item: WorkItemRecord): Promise<void>;
  riskApproval(item: WorkItemRecord, published: MergePublication): Promise<RiskApproval>;
  askRiskApproval(item: WorkItemRecord, published: MergePublication): Promise<MergeStep>;
  /* Security: Whether the files that need a person are still the ones that `publish` told the risk with. It runs in the
   * transaction that starts the merge, so nobody can change them in between.
   */
  sameRiskRules?(published: MergePublication): Promise<(q: Q) => Steps<boolean>>;
  mergedOutsideLane(
    item: WorkItemRecord,
  ): Promise<Omit<ConfirmedRemoteMerge, "itemId" | "confirmedAt"> | null | "unknown">;
  policyFixAttempts?(item: WorkItemRecord): Promise<number>;
  ciRerunLimit?(item: WorkItemRecord): Promise<number | undefined>;
  completed(): unknown;
  announceMerged?(q: Q, item: WorkItemRecord): Steps<void>;
  keepLeftForLater?(q: Q, item: WorkItemRecord, drafts: SubIssueDraft[]): Steps<void>;
};

async function reviewBeforePublish(
  merge: MergeContext,
  caps: MergeCapabilities,
  place: HostPlace,
): Promise<MergeStep | null> {
  const open = await caps.openPull?.(merge.item);
  if (!open) return null;
  const { order } = await caps.settings(merge.item, open.signal);
  const { entered } = place;
  const githubQueue = () => baseHasMergeQueue(merge.store, open, caps.now());
  if (order !== "queue" && !entered && !(await githubQueue())) return null;
  const enqueues = async () => !entered && (await githubQueue());
  return reviewBeforeGit(merge, open, enqueues, (change) => place.leave(change));
}

const CANCELLED_CI_RERUN = "cancelled or timed-out CI job";

async function rerunCiForMerge(
  store: Db,
  item: WorkItemRecord,
  caps: MergeCapabilities,
  turn: LaneTurn,
  publication: MergePublication,
  policy: PolicyRead,
): Promise<MergeStep | null> {
  if (turn.kind !== "blocked" || turn.block !== "ci_failed") return null;
  const { readiness, head, base } = turn.pull;
  const { repository } = publication;
  const infrastructure = await rerunInfrastructureFailure(
    store,
    item,
    caps,
    turn.pull,
    publication,
  );
  if (infrastructure === "restart") return null;
  if (infrastructure) return infrastructure;
  const limit = await caps.ciRerunLimit?.(item);
  if (await store.run((q) => ciRerunLimitReachedSteps(q, item.id, head, "automatic", limit)))
    return null;
  const proof = readiness.onlyCancelled
    ? null
    : await proveFailedCi(
        store,
        item.id,
        turn.pull,
        repository,
        policy && !("ok" in policy) ? policy : null,
      );
  if ((!readiness.onlyCancelled && !proof) || (await caps.stopped())) return null;
  const checks = proof ? new Intl.ListFormat("en").format(proof.checks) : "";
  const proven = proof?.unreached
    ? "the failed tests aren't reached by this change"
    : `${checks} passed locally`;
  const result = await rerunItemCi({
    store,
    itemId: item.id,
    label: item.key,
    reason: proof ? proven : CANCELLED_CI_RERUN,
    rerun: (claims) => publication.rerunCi(head, proof ? proof.runIds : "cancelled", claims),
    now: caps.now,
    ...(limit === undefined ? {} : { limit }),
  }).catch((error: unknown) => {
    journalCaught(error, "advance.rerunCiForMerge", item.id);
    return null;
  });
  if (await caps.stopped()) return { kind: "obsolete" };
  if (!result?.rerun) return null;
  const message = proof
    ? `Re-ran failed CI jobs on ${head.slice(0, 7)}${limit === undefined ? " once" : ""}: ${proven}.`
    : `Re-ran cancelled CI jobs on ${head.slice(0, 7)}.`;
  await store.run((q) => caps.voice.status(q, item, message, `${item.id}:ci-rerun:${head}`));
  await caps.voice.flush();
  return { kind: "wait", reason: "ci", message, base, head };
}

const INFRASTRUCTURE_RERUNS = 2;

async function rerunInfrastructureFailure(
  store: Db,
  item: WorkItemRecord,
  caps: MergeCapabilities,
  { readiness, head, base }: PullFacts,
  published: MergePublication,
): Promise<MergeStep | "restart" | null> {
  const runs = (readiness.failedChecks ?? []).map((check) =>
    Number(readiness.failedRuns?.get(check.name)?.runId),
  );
  if (runs.length === 0 || runs.some((run) => !run)) return null;
  const runIds = [...new Set(runs)];
  const infrastructure = await published
    .infrastructureFailure(head, runIds)
    .catch((error: unknown) => {
      journalCaught(error, "advance.infrastructureFailure", item.id);
      return false;
    });
  if (!infrastructure) return null;
  const result = await rerunItemCi({
    store,
    itemId: item.id,
    label: item.key,
    reason: "CI failed before running repository code",
    rerun: (claims) => published.rerunCi(head, runIds, claims),
    now: caps.now,
    journal,
    limit: INFRASTRUCTURE_RERUNS,
    infrastructure: true,
  }).catch((error: unknown) => {
    journalCaught(error, "advance.rerunInfrastructureFailure", item.id);
    return null;
  });
  if (await caps.stopped()) return { kind: "obsolete" };
  if (!result?.rerun) return "restart";
  const message = `Re-ran CI jobs that failed while setting up on ${head.slice(0, 7)}.`;
  const key = `${item.id}:ci-infrastructure-rerun:${head}:${result.rerun.runIds.join(",")}`;
  await store.run((q) => caps.voice.status(q, item, message, key));
  await caps.voice.flush();
  return { kind: "wait", reason: "ci", message, base, head };
}

class RiskRulesMoved extends Error {}

const RISK_RULES_MOVED =
  "The files that need a person changed meanwhile. Paws looks at this pull request again.";

export async function advanceMerge(
  store: Db,
  input: { itemId: string; payload: unknown; jobId: number },
  caps: MergeCapabilities,
): Promise<MergeStep> {
  try {
    return await advance(store, input, caps);
  } catch (error) {
    if (error instanceof FlowHolds) return heldByFlow(store, input, caps, error);
    if (error instanceof CommitMoved) return afterMove(store, input, caps, error);
    if (!(error instanceof RiskRulesMoved)) throw error;
    return {
      kind: "wait",
      reason: "policy",
      reread: true,
      queued: true,
      message: RISK_RULES_MOVED,
    };
  }
}

async function afterMove(
  store: Db,
  { itemId, jobId }: { itemId: string; jobId: number },
  caps: MergeCapabilities,
  { gate, message }: CommitMoved,
): Promise<MergeStep> {
  const item = await store.run((q) => getWorkItemSteps(q, itemId));
  if (item?.state !== "merge_queue") return { kind: "obsolete" };
  const back =
    gate.at === "pull" ? await backToCloseout({ store, item, caps }, gate.head, jobId) : null;
  return (
    back ?? {
      ...{ kind: "wait", reason: "policy", reread: true, queued: true },
      message: `${message} Paws looks at this pull request again.`,
    }
  );
}

async function heldByFlow(
  store: Db,
  { itemId, jobId }: { itemId: string; jobId: number },
  caps: MergeCapabilities,
  { gate, message }: FlowHolds,
): Promise<MergeStep> {
  const item = await store.run((q) => getWorkItemSteps(q, itemId));
  if (!item) return { kind: "obsolete" };
  const merge = { store, item, caps };
  const unknown = gate.at === "pull" ? await backToCloseout(merge, gate.head, jobId) : null;
  if (unknown) return unknown;
  const wait = await flowWait(merge, gate);
  return { kind: "wait", ...(wait ?? { reason: "flow", queued: true, flow: gate, message }) };
}

/* Security: Runs right before a merge call, in the transaction that starts its execution. */
async function mayStillMerge(
  caps: MergeCapabilities,
  published: MergePublication,
  itemId: string,
  head: string,
) {
  const same = await caps.sameRiskRules?.(published);
  return function* (q: Q): Steps<void> {
    yield* mayGoOn(itemId, { at: "merge", head })(q);
    if (same && !(yield* same(q))) throw new RiskRulesMoved();
  };
}

async function advance(
  store: Db,
  input: { itemId: string; payload: unknown; jobId: number },
  caps: MergeCapabilities,
): Promise<MergeStep> {
  const { item, confirmed, reviewOnly } = await store.run(function* (q) {
    const current = yield* getWorkItemSteps(q, input.itemId);
    return {
      item: current,
      confirmed: current && (yield* getConfirmedRemoteMergeSteps(q, current.id)),
      reviewOnly: current !== null && (yield* personMergeRequiredSteps(q, current)),
    };
  });
  if (
    item === null ||
    item.state === "cancelled" ||
    item.state === "merged" ||
    item.state === "completed"
  )
    return { kind: "obsolete" };
  if (confirmed) {
    await completeMerged(store, item, caps, caps.announceMerged);
    return { kind: "obsolete" };
  }
  const outside = await mergedOutsideLane(store, item, caps);
  if (outside) return outside;
  const merge: MergeContext = { store, item, caps };
  const called = await afterMergeCall(merge, caps, input.jobId);
  if (called) return called;
  const place = await hostPlace(merge, input.payload, (pull) =>
    mergedInQueue(store, item, caps, pull),
  );
  if ("kind" in place) return place;
  const gates = await store.run(function* (q) {
    const feedback = yield* feedbackPendingSteps(q, item.id);
    const blockers = feedback ? null : yield* caps.dependencyHold(q, item.id);
    return { feedback, blockers };
  });
  const passed = await passedCommit(store, item);
  if (place.entered) {
    const next = (await getItemCandidate(store, item.id))?.sha ?? passed;
    const changed = place.head !== null && !(place.head === passed && place.head === next);
    const back = reviewOnly || gates.feedback || gates.blockers !== null || changed;
    if (back || (await flowHolds(store, item.id, passed))) {
      const still = await place.leave();
      if (still) return still;
    }
  }
  const held = await feedbackHold(merge, place.payload, gates.feedback);
  if (held) return held;
  const waiting = await dependencyWait(store, item, caps, gates.feedback ? undefined : gates);
  if (waiting) return waiting;
  const hold = passed === null ? null : await flowWait(merge, { at: "pull", head: passed });
  if (hold) return { kind: "wait", ...hold };
  const early = reviewOnly ? null : await reviewBeforePublish(merge, caps, place);
  if (early) return early;
  const published = await caps.publish(item);
  if ("kind" in published) return published;
  // Invariant: Paws never rebases a pull request that is in GitHub's queue, also when it can't read the rules now.
  const { entered } = place;
  const asks = entered ? null : await flowMergeWait(merge, published);
  if (asks?.kind === "wait")
    return (await backToCloseout(merge, published.head, input.jobId)) ?? asks;
  if (asks) return asks;
  const riskApproval = await caps.riskApproval(item, published);
  // Invariant: Work added through MCP, and work made from it, merges only at a head a person approved: a head the lane rebased, or any other head the pull request moved to, reads its own approval and never inherits this one.
  const exactHeadOnly = (await store.run((q) => outsideOriginSteps(q, item.id))) !== null;
  if (await caps.stopped()) return { kind: "obsolete" };
  const { repository, pull } = published;
  const { voice } = caps;
  const mergeSettings = await caps.settings(item, published.signal);
  if (!reviewOnly && (entered || (await baseHasMergeQueue(store, published, caps.now())))) {
    const accepted = await acceptedCommit(store, item.id, published.head);
    const still =
      riskApproval === "missing" || !accepted ? await place.leave(pullPlace(published)) : null;
    if (still) return still;
    if (riskApproval === "missing") return holdForRisk(store, item, caps, published);
    const refused = await githubQueuePolicy(merge, caps, published, place);
    if (refused) return refused;
    const stale = accepted && (await recheckChanged(store, item, caps, published.worktree));
    if (stale) {
      const queued = await place.leave(pullPlace(published));
      if (queued) return queued;
    }
    if (!accepted || stale) {
      await reverify(
        merge,
        { kind: "reverify", head: published.head, base: "", rebased: false },
        input.jobId,
      );
      return { kind: "returned" };
    }
    const handed = await mergeThroughGitHubQueue(
      merge,
      place.payload,
      published,
      await mayStillMerge(caps, published, item.id, published.head),
      (change) => place.leave(change),
      baseQueueCache(store, published, () => caps.now()),
    );
    if (handed !== "no_queue") {
      if (handed.kind === "merged")
        await checkQueueBehind(store, {
          repository: queueName(repository),
          main: null,
          now: caps.now(),
        });
      return handed;
    }
    forgetRequiredQueue(store, published);
  }
  const queued = !reviewOnly && mergeSettings.order === "queue";
  if (queued) {
    const wait = await mergeQueueTurn(merge, published);
    if (wait && "kind" in wait) return wait;
    if (wait?.reason === "ahead" && (await recheckChanged(store, item, caps, published.worktree))) {
      await reverify(
        merge,
        { kind: "reverify", head: published.head, base: "", rebased: false },
        input.jobId,
      );
      return { kind: "returned" };
    }
    if (wait) return { kind: "wait", ...wait };
    if (await caps.stopped()) return { kind: "obsolete" };
  }
  const run = { isCancelled: () => mergeHeld(merge), sleep: caps.sleep ?? sleep };
  const lane: MergeLane = {
    ...run,
    host: published.host,
    change: published.change,
    ...(published.authorize ? { authorize: published.authorize } : {}),
    branch: published.branch,
    git: published.git(run),
    publishedAt: async (head) => {
      const candidate = await getItemCandidate(store, item.id);
      return candidate?.sha === head ? candidate.recordedAt : null;
    },
    ...(caps.ownComment ? { ownComment: caps.ownComment(queueName(repository)) } : {}),
    ...(mergeSettings.mainMoved === "overlap" || mergeSettings.mainMoved === "green"
      ? {
          overlap: {
            packages: await caps.packages(queueName(repository)),
            anyFiles: mergeSettings.mainMoved === "green",
          },
        }
      : {}),
    ...(caps.countRead ? { countRead: caps.countRead } : {}),
    now: caps.now,
    signal: published.signal,
  };
  let mainPolicy: PolicyRead | undefined;
  let mergedPolicyError: MergeResultPolicyError | undefined;
  let configError: string | undefined;
  let manualReady: { base: string; head: string } | undefined;
  const turn = await laneTurn({
    read: () => readLaneFacts(lane),
    facts: async (facts) => {
      facts.readiness = await collectCiFailure(merge, pull.number, facts.head, facts.readiness);
      mainPolicy = await caps.policyDigests(item, published.worktree);
      const risk =
        exactHeadOnly && facts.head !== published.head
          ? {
              head: facts.head,
              approval: await caps.riskApproval(item, { ...published, head: facts.head }),
            }
          : { head: published.head, approval: riskApproval };
      return mergeFacts(
        store,
        item.id,
        facts,
        mainPolicy,
        mergeSettings.mainMoved,
        risk,
        caps.now(),
      );
    },
    rebase: async (facts) => {
      const rebased =
        mergeSettings.mainMoved === "ci" && caps.mirrorsOff?.()
          ? await updateOnHost(store, item, caps, lane, facts)
          : await rebaseOnRunner(item, caps, lane, facts);
      if (rebased.rebased)
        await store.transaction((q) =>
          recordItemCandidateSteps(
            q,
            {
              itemId: item.id,
              sha: rebased.head,
              branch: rebased.branch,
              recordedAt: caps.now(),
            },
            { start: false },
          ),
        );

      return rebased;
    },
    squash: async (head, facts) => {
      mergedPolicyError = await caps.mergeResultPolicy?.(item, published.worktree, {
        base: facts.base,
        head,
      });
      if (mergedPolicyError !== undefined)
        return {
          merged: false,
          outcome: "invalid",
          branch: facts.branch,
          base: facts.base,
          head,
          message: mergedPolicyMessage(mergedPolicyError.error),
        };
      configError = await caps.repositoryConfigError?.(item, published.worktree, {
        base: facts.base,
        head,
      });
      if (configError !== undefined)
        return {
          merged: false,
          outcome: "invalid",
          branch: facts.branch,
          base: facts.base,
          head,
          message: configError,
        };
      if (reviewOnly) {
        if (!(await mergeHeld(merge))) manualReady = { base: facts.base, head };
        return { merged: false, outcome: "blocked", branch: facts.branch, base: facts.base, head };
      }
      const mayMerge = await mayStillMerge(caps, published, item.id, head);
      const act = actHere(store, caps, (q) =>
        askDeliverySteps(
          q,
          MERGE_EXECUTION,
          {
            ...{ itemId: item.id, repository: queueName(repository), number: pull.number },
            ...{ url: pull.url, head, base: facts.base },
          },
          caps.now(),
        ),
      );
      const squashed = await mergeOnHost(
        lane,
        { head, base: facts.base },
        { ...published.commit, summary: published.summary },
        {
          ...(caps.syncPullComments
            ? { beforeSquash: () => caps.syncPullComments!(item, published) }
            : {}),
          beforeMergeCall: (expectedHead) =>
            act.begin(function* (q) {
              yield* mayMerge(q);
              yield* voice.status(
                q,
                item,
                "Merging",
                `${item.id}:squash:${expectedHead}`,
                "squash",
              );
              yield* enqueueWorkspaceWebhookSteps(q, {
                type: "pull_request.ready",
                itemId: item.id,
                url: pullUrl(repository, pull),
                pullNumber: pull.number,
                head: expectedHead,
                now: caps.now(),
              });
            }),
        },
      ).catch(async (error: unknown) => {
        await act.end(
          error instanceof MergeCallError
            ? { result: { merged: false, outcome: "refused" } satisfies MergeCame }
            : { later: caps.now() + LOOK_MS, reason: errorSummary(error) },
        );
        if (error instanceof ExecutionTaken)
          return { merged: false, outcome: "unknown", branch: facts.branch, head } as const;
        throw error;
      });
      if (squashed.outcome === "unknown")
        await act.end({ later: caps.now() + LOOK_MS, reason: PENDING_MERGE });
      else {
        const { merged, outcome, sha = null } = squashed;
        const came: MergeCame = merged ? { merged, commit: sha } : { merged, outcome };
        await act.end({ result: came });
      }
      return squashed;
    },
  });
  if (mainPolicy && !("ok" in mainPolicy)) await caps.policyLoads?.(queueName(repository));
  if (manualReady) {
    if (await caps.stopped()) return { kind: "obsolete" };
    return {
      kind: "wait",
      reason: "review",
      queued: true,
      message: "Checks passed. Waiting for a person to merge this pull request in GitHub.",
      fact: { code: "by_hand", number: pull.number },
      manualReview: {
        pullNumber: pull.number,
        url: pullUrl(repository, pull),
        head: manualReady.head,
      },
      ...manualReady,
    };
  }
  if (turn.kind === "stopped" && turn.result.outcome === "unknown") return pendingMergeOutcome();
  if ((turn.kind === "stopped" || turn.kind === "blocked") && !(await caps.stopped())) {
    const late = await reviewHold(store, item.id, caps.now(), await caps.feedbackWait(item));
    if (late) return late;
  }
  const rerun = await rerunCiForMerge(store, item, caps, turn, published, mainPolicy ?? null);
  if (rerun) return rerun;
  const ciFixLimit = await caps.ciFixAttempts(item);
  const result = turn.kind === "merged" || turn.kind === "stopped" ? turn.result : null;
  const conflict: RebaseConflict = {
    base: result?.base ?? null,
    files: result?.conflictFiles ?? null,
  };
  const now = caps.now();
  const { rebaseBudget, ciFixes } = await store.run(function* (q) {
    return {
      rebaseBudget: yield* rebaseBudgetForSteps(q, item.id, conflict, now),
      ciFixes: yield* fixRoundsSteps(q, item.id),
    };
  });
  const { step, leaveQueue } = serialMergeStep({
    turn,
    queued,
    mainMoved: mergeSettings.mainMoved,
    rebaseBudget,
    ciFixes,
    ciFixLimit,
  });
  if (leaveQueue) {
    await store.run(function* (q) {
      yield* leaveMergeQueueSteps(q, item.id);
      yield* wakeMergesBehindSteps(q, caps.now());
    });
  }
  const acceptedHead = (await store.run((q) => getWorkItemSteps(q, item.id)))?.acceptedHead ?? null;
  if (step.kind === "carry" && acceptedHead !== null)
    await store.run((q) =>
      recordCarriedAcceptSteps(q, {
        itemId: item.id,
        head: step.head,
        acceptedHead,
        base: step.base,
        now: caps.now(),
      }),
    );
  if (step.kind === "wait" && step.reason === "ci") {
    if (await caps.stopped()) return { kind: "obsolete" };
    if (turn.kind !== "blocked" || turn.block !== "ci_pending") return step;
    const returned = await waitConflict(merge, pull.number, { for: "CI", main: turn.pull.base });
    if (returned === null) return step;
    await store.run(function* (q) {
      yield* leaveMergeQueueSteps(q, item.id);
      yield* wakeMergesBehindSteps(q, caps.now());
    });
    return returned;
  }
  if (turn.kind === "merged") {
    if (queued && (caps.mergeParallel?.() ?? 1) > 1)
      await recordLaneMerge(
        store,
        { repository: queueName(repository), lane: await caps.mergeLane(item) },
        pull.number,
        caps.now(),
      );
    await checkQueueBehind(store, {
      repository: queueName(repository),
      main: turn.result.sha ?? null,
      now: caps.now(),
    });
    await store.transaction((q) =>
      recordConfirmedRemoteMergeSteps(q, {
        itemId: item.id,
        repositoryOwner: repository.owner,
        repositoryName: repository.repo,
        pullNumber: pull.number,
        pullUrl: pull.url,
        mergeSha: turn.result.sha ?? null,
        confirmedAt: caps.now(),
      }),
    );
  }
  // Invariant: A deferred stop owns the next step after an unsent or unsuccessful squash.
  if (turn.kind !== "merged" && (await store.run((q) => mergeStopRequestedSteps(q, item.id))))
    return { kind: "obsolete" };
  if (await caps.stopped()) {
    if (turn.kind === "merged") await completeMerged(store, item, caps);
    return { kind: "obsolete" };
  }
  if (turn.kind === "merged") return { kind: "merged" };
  await caps.assertReady(item);
  if ((await store.run((q) => getWorkItemSteps(q, item.id)))?.state === "awaiting_input")
    return { kind: "obsolete" };
  if (step.kind === "unreadable") throw new Error(step.message);
  if (mergedPolicyError !== undefined) return returnForPolicy(merge, mergedPolicyError, ciFixLimit);
  if (configError !== undefined)
    return holdForRepositoryConfig(merge, configError, { base: result?.base, head: result?.head });
  if (step.kind === "hold_policy" && mainPolicy && "ok" in mainPolicy)
    return holdForMainPolicy(store, item, caps, queueName(repository), mainPolicy, {
      base: step.base,
      head: step.head,
    });
  if (step.kind === "ask_risk")
    return holdForRisk(
      store,
      item,
      caps,
      exactHeadOnly && turn.kind === "blocked" && turn.pull.head !== published.head
        ? { ...published, head: turn.pull.head }
        : published,
    );
  if (step.kind === "reverify") {
    await reverify(merge, step, input.jobId);
    if (step.rebased) await voice.flush();
    return { kind: "returned" };
  }
  if (step.kind === "carry") {
    await store.run((q) =>
      voice.status(q, item, step.message, `${item.id}:branch-updated:${step.head}`),
    );
    await voice.flush();
    const { message, base, head } = step;
    const fact = { code: "branch_updated", main: base.slice(0, 7) } as const;
    return { kind: "wait", reason: "ci", message, fact, base, head };
  }
  if (step.kind === "wait") return step;
  if (step.kind === "ask_conflict") {
    if (
      await askHelp(
        merge,
        `${step.message} Reply with guidance to continue, or stop the task.`,
        "rebase_budget_spent",
      )
    ) {
      await voice.flush();
      return { kind: "asked" };
    }
    return { kind: "failed", reason: "merge", message: step.message };
  }
  if (
    step.kind === "return" &&
    step.reason === "rebase-conflict" &&
    (await sendBack(
      merge,
      "rebase-conflict",
      function* (q) {
        return (yield* rebaseBudgetForSteps(q, item.id, conflict, caps.now())).allowed;
      },
      REBASE_CONFLICT_INSTRUCTION,
      {
        thought: () => REBASE_CONFLICT_THOUGHT,
        conflict: {
          pullNumber: pull.number,
          head: result?.head ?? published.head,
          base: conflict.base,
        },
        record: (q, jobId) =>
          recordRebaseReturnSteps(q, {
            itemId: item.id,
            jobId,
            candidate: result?.head ?? null,
            reason: "merge",
            ...conflict,
            recordedAt: caps.now(),
          }),
      },
    ))
  )
    return { kind: "returned" };
  if (turn.kind === "blocked" && turn.block === "ci_failed") {
    const { readiness, head } = turn.pull;
    const checks = readiness.failedChecks ?? [];
    const roundChecks = readiness.outcome === "ci_failed" ? readiness.checks : undefined;
    if (
      step.kind === "return" &&
      (await sendBack(
        merge,
        "ci-failed",
        (_q, fixes) => syncSteps(() => fixes < ciFixLimit),
        ciFixHandoff(checks, readiness.waitingChecks),
        {
          thought: (attempt) => ciFixRoundLine(checks, attempt, ciFixLimit),
          record: (q, _, attempt) =>
            ciRoundSteps(q, merge, head, roundChecks, "agent", ciFixLimit, attempt),
          failedChecks: checks,
          pullNumber: pull.number,
        },
      ))
    )
      return { kind: "returned" };
    if (await askHelp(merge, ciFixQuestion(checks, ciFixLimit, pull.url), "budget_spent")) {
      await ciRoundAsync(merge, head, roundChecks, "asked", ciFixLimit, null);
      await voice.flush();
      return { kind: "asked" };
    }
    await ciRoundAsync(merge, head, roundChecks, "failed", ciFixLimit, null);
  }
  // Why: A person merged the pull request on GitHub during the turn, so the lane found it closed.
  const late = await mergedOutsideLane(store, item, caps);
  if (late) return late;
  if (refusedForMergeQueue(result)) {
    requireBaseQueue(store, published, caps.now());
    return {
      kind: "wait",
      reason: "ci",
      message:
        "GitHub merges this pull request only through its merge queue. Adding it there next.",
      head: result?.head ?? published.head,
    };
  }
  if (refusedForPendingCheck(result) && result?.head !== undefined) {
    const message = `GitHub refused the merge because a required check has not finished. Waiting for CI on ${result.head.slice(0, 7)}.`;
    return { kind: "wait", reason: "ci", message, head: result.head };
  }
  const denials = (head: string) => store.run((q) => countMergeDenialsSteps(q, item.id, head));
  if (
    result?.outcome === "merge_denied" &&
    result.why !== undefined &&
    result.why !== "not_allowed" &&
    result.head !== undefined &&
    (await denials(result.head)) + 1 < MERGE_DENIAL_LIMIT &&
    (await askHelp(
      merge,
      mergeDeniedQuestion({
        reason: result.reason,
        head: result.head,
        pullUrl: pull.url,
      }),
      MERGE_DENIED_REASON,
      [RETRY_MERGE],
    ))
  ) {
    await voice.flush();
    return { kind: "asked" };
  }
  const message = failure(turn, step);
  await store.run((q) =>
    voice.thought(q, item, message, `${item.id}:merge:${result?.outcome ?? step.kind}`),
  );
  return { kind: "failed", reason: "merge", message };
}

const acceptedCommit = (store: Db, itemId: string, head: string) =>
  store.run((q) => acceptedCommitSteps(q, itemId, head));

/* Invariant: The commit that Paws publishes next: the accepted one, or its own rebase of it. */
async function passedCommit(store: Db, item: WorkItemRecord): Promise<string | null> {
  const candidate = (await getItemCandidate(store, item.id))?.sha;
  return candidate !== undefined && (await acceptedCommit(store, item.id, candidate))
    ? candidate
    : item.acceptedHead;
}

/* Why: A workflow asks only about a commit that Closeout accepted, so nobody would ever say yes to another one. */
async function backToCloseout(
  merge: MergeContext,
  head: string,
  jobId: number,
): Promise<MergeStep | null> {
  if (await acceptedCommit(merge.store, merge.item.id, head)) return null;
  if (await merge.caps.stopped()) return { kind: "obsolete" };
  await reverify(merge, { kind: "reverify", head, base: "", rebased: false }, jobId);
  return { kind: "returned" };
}

async function githubQueuePolicy(
  merge: MergeContext,
  caps: MergeCapabilities,
  published: MergePublication,
  place: HostPlace,
): Promise<MergeStep | undefined> {
  const { item } = merge;
  if (!caps.mergeResultPolicy) return undefined;
  const watch = githubQueueWatch(place.payload);
  let main: string | null;
  try {
    main = await caps.fetchMain(item);
  } catch (error) {
    journalCaught(error, "advance.githubQueuePolicy", item.id);
    return {
      kind: "wait",
      reason: "ci",
      message: "Could not read main to check the merge result's Closeout policy. Trying again.",
      head: published.head,
      ...(watch ? { githubQueue: watch } : {}),
    };
  }
  if (await caps.stopped()) return { kind: "obsolete" };
  if (main === null) return undefined;
  const repository = queueName(published.repository);
  const mainPolicy = await caps.policyDigests(item, published.worktree);
  if (mainPolicy && "ok" in mainPolicy) {
    const still = await place.leave(pullPlace(published));
    if (still) return still;
    return {
      ...(await holdForMainPolicy(merge.store, item, caps, repository, mainPolicy, {
        head: published.head,
      })),
      githubQueue: { queued: false },
    };
  }
  if (mainPolicy) await caps.policyLoads?.(repository);
  const broken = await caps.mergeResultPolicy(item, published.worktree, {
    base: main,
    head: published.head,
  });
  const configError = broken
    ? undefined
    : await caps.repositoryConfigError?.(item, published.worktree, {
        base: main,
        head: published.head,
      });
  if (!broken && configError === undefined) return undefined;
  const still = await place.leave(pullPlace(published));
  if (still) return still;
  if (configError !== undefined)
    return {
      ...(await holdForRepositoryConfig(merge, configError, { head: published.head })),
      githubQueue: { queued: false },
    };
  if (!broken) return undefined;
  return returnForPolicy(merge, broken, await (caps.policyFixAttempts ?? caps.ciFixAttempts)(item));
}

async function holdForMainPolicy(
  store: Db,
  item: WorkItemRecord,
  caps: MergeCapabilities,
  repository: string,
  unreadable: MainPolicyUnreadable,
  candidate: { base?: string; head: string },
): Promise<Extract<MergeStep, { kind: "wait" }>> {
  const message =
    (await caps.holdForPolicy?.(item, repository, unreadable)) ??
    `The Closeout policy on main doesn't load: ${unreadable.message}. Paws merges again once it's fixed.`;
  await store.run((q) =>
    caps.voice.status(q, item, message, `${item.id}:policy-unreadable:${message}`),
  );
  return { kind: "wait", reason: "policy", queued: true, message, ...candidate };
}

async function holdForRepositoryConfig(
  { store, item, caps }: MergeContext,
  error: string,
  candidate: { base?: string | undefined; head?: string | undefined },
): Promise<Extract<MergeStep, { kind: "wait" }>> {
  const message = `Paws can't parse this pull request's \`.agents/paws.yaml\`: ${error}. It merges once the file parses.`;
  await store.run((q) =>
    caps.voice.status(q, item, message, `${item.id}:repository-config:${message}`),
  );
  return {
    kind: "wait",
    reason: "policy",
    waitReason: "repository_config",
    queued: true,
    message,
    ...(candidate.base ? { base: candidate.base } : {}),
    ...(candidate.head ? { head: candidate.head } : {}),
  };
}

function mergedPolicyMessage(error: string): string {
  return `The Closeout policy doesn't load once this pull request merges into main: ${error}`;
}

async function returnForPolicy(
  merge: MergeContext,
  { error, reference }: MergeResultPolicyError,
  limit: number,
): Promise<MergeStep> {
  const message = mergedPolicyMessage(error);
  const handoff = `${message}. Paws did not merge it. Update the branch onto origin/main and fix .agents/closeout.yaml or the files it references so the policy loads on top of main.\n\n${reference}`;
  if (
    await sendBack(
      merge,
      "policy-invalid",
      (_q, fixes) => syncSteps(() => fixes < limit),
      handoff,
      {
        thought: () => `${message}. Sent it back to the agent.`,
        record: () => syncSteps(() => {}),
      },
    )
  ) {
    await merge.caps.voice.flush();
    return { kind: "returned" };
  }
  if (await askHelp(merge, `${message}. Reply with guidance to continue, or stop the task.`)) {
    await merge.caps.voice.flush();
    return { kind: "asked" };
  }
  return { kind: "failed", reason: "merge", message };
}

async function updateOnHost(
  store: Db,
  item: WorkItemRecord,
  caps: MergeCapabilities,
  lane: MergeLane,
  pull: PullFacts,
): Promise<RebaseResult> {
  const { host, change, signal } = lane;
  if (await lane.isCancelled()) return { rebased: false, result: cancelled(pull.branch) };
  const updated: UpdateBranchResult = host.updateBranch
    ? await host.updateBranch({ change, expectedHead: pull.head, base: pull.base }, { signal })
    : { outcome: "unknown", message: "this code host can't update a branch" };
  signal.throwIfAborted();
  if (updated.outcome === "conflict")
    return {
      rebased: false,
      result: {
        merged: false,
        outcome: "conflict",
        branch: pull.branch,
        base: pull.base,
        message: "rebase conflict",
      },
    };
  let moved = updated.outcome === "refused" ? updated.movedTo : null;
  let reason = "message" in updated ? updated.message : "the branch has another commit";
  if (updated.outcome === "updated") {
    const adopted = await lane.git
      .adopt(
        { head: pull.head, base: pull.base, rebased: updated.head, ontoFetchedMain: true },
        signal,
      )
      .catch((error: unknown) => {
        signal.throwIfAborted();
        return { refused: error instanceof Error ? error.message : String(error) };
      });
    if (!("refused" in adopted)) return adopted;
    moved = updated.head;
    reason = adopted.refused;
  }
  journal(`item ${item.key} rebases without GitHub's update-branch: ${reason}`);
  if (moved !== null) {
    const sha = moved;
    await store.transaction((q) =>
      recordItemCandidateSteps(
        q,
        {
          itemId: item.id,
          sha,
          branch: pull.branch,
          recordedAt: caps.now(),
        },
        { start: false },
      ),
    );
  }
  return rebaseOnRunner(item, caps, lane, pull, moved ?? undefined);
}

async function rebaseOnRunner(
  item: WorkItemRecord,
  caps: MergeCapabilities,
  { git, signal }: MergeLane,
  pull: PullFacts,
  from?: string,
): Promise<RebaseResult> {
  const asked: RunnerRebase = caps.runnerRebase
    ? await caps
        .runnerRebase(item, { head: pull.head, main: pull.base }, signal)
        .catch((error: unknown) => {
          if (signal.aborted) throw error;
          return {
            outcome: "failed" as const,
            reason: error instanceof Error ? error.message : String(error),
          };
        })
    : { outcome: "failed", reason: "no runner rebase" };
  signal.throwIfAborted();
  if (asked.outcome === "conflict")
    return {
      rebased: false,
      result: {
        merged: false,
        outcome: "conflict",
        branch: pull.branch,
        base: pull.base,
        message: "rebase conflict",
        ...(asked.files.length > 0 ? { conflictFiles: asked.files } : {}),
      },
    };
  let reason = asked.outcome === "failed" ? asked.reason : "";
  if (asked.outcome === "rebased") {
    const adopted = await git
      .adopt({ head: pull.head, base: pull.base, rebased: asked.head }, signal)
      .catch((error: unknown) => {
        if (signal.aborted) throw error;
        return { refused: error instanceof Error ? error.message : String(error) };
      });
    if (!("refused" in adopted)) return adopted;
    reason = `refused ${asked.head.slice(0, 7)}: ${adopted.refused}`;
  }
  journal(`item ${item.key} rebases on the control plane: runner rebase ${reason}`);
  return git.rebase(asked.outcome === "rebased" ? asked.head : from);
}

const pullPlace = ({ repository, pull }: MergePublication) => ({
  repository: queueName(repository),
  ...pull,
});

function queueName(repository: { owner: string; repo: string }): string {
  return `${repository.owner}/${repository.repo}`;
}

/* Why: The merge went through, and Paws stopped before it told the work. */
function* calledMergeSteps(q: Q, itemId: string) {
  const call = yield* mergeExecutionSteps(q, itemId);
  if (call?.state !== "done" || !call.result?.merged) return null;
  const [repositoryOwner = "", repositoryName = ""] = call.input.repository.split("/");
  return {
    ...{ repositoryOwner, repositoryName, mergeSha: call.result.commit },
    ...{ pullNumber: call.input.number, pullUrl: call.input.url },
  };
}

async function mergedOutsideLane(
  store: Db,
  item: WorkItemRecord,
  caps: MergeCapabilities,
): Promise<MergeStep | null> {
  const merge =
    (await store.run((q) => calledMergeSteps(q, item.id))) ?? (await caps.mergedOutsideLane(item));
  if (merge === "unknown")
    return (await store.run((q) => mergeCallInFlightSteps(q, item.id)))
      ? pendingMergeOutcome()
      : null;
  if (merge === null) return null;
  return mergedByHost(store, item, caps, merge);
}

async function mergedInQueue(
  store: Db,
  item: WorkItemRecord,
  caps: MergeCapabilities,
  { repository, number, url, commit }: MergedPull,
): Promise<MergeStep> {
  const [repositoryOwner = "", repositoryName = ""] = repository.split("/");
  const pull = { repositoryOwner, repositoryName, pullNumber: number, pullUrl: url };
  const step = await mergedByHost(store, item, caps, { ...pull, mergeSha: commit });
  if (step?.kind === "merged")
    await checkQueueBehind(store, { repository, main: commit, now: caps.now() });
  return step ?? { kind: "obsolete" };
}

async function mergedByHost(
  store: Db,
  item: WorkItemRecord,
  caps: MergeCapabilities,
  merge: Omit<ConfirmedRemoteMerge, "itemId" | "confirmedAt">,
): Promise<MergeStep | null> {
  const current = await store.run((q) => getWorkItemSteps(q, item.id));
  if (current?.state !== "merge_queue") return null;
  await store.transaction((q) =>
    recordConfirmedRemoteMergeSteps(q, { ...merge, itemId: item.id, confirmedAt: caps.now() }),
  );
  await store.run((q) => leaveMergeQueueSteps(q, item.id));
  await store.run((q) => wakeMergesBehindSteps(q, caps.now()));
  journal(
    `item ${item.key} merged outside the merge lane: #${merge.pullNumber} at ${merge.mergeSha ?? "unknown commit"}`,
  );
  if (await caps.stopped()) {
    await completeMerged(store, item, caps);
    return { kind: "obsolete" };
  }
  return { kind: "merged" };
}

async function completeMerged(
  store: Db,
  item: WorkItemRecord,
  caps: MergeCapabilities,
  announce?: MergeCapabilities["announceMerged"],
): Promise<void> {
  const completed = await store.transaction((q) =>
    completeMergedItemSteps(q, {
      itemId: item.id,
      now: caps.now(),
      announce,
      keepLeftForLater: caps.keepLeftForLater?.bind(caps),
    }),
  );
  if (completed) await caps.completed();
}

/* Invariant: While a merge call is open, this only looks at what came of it. Null means that the lane may go on. */
async function afterMergeCall(
  merge: MergeContext,
  caps: MergeCapabilities,
  jobId: number,
): Promise<MergeStep | null> {
  const { store, item } = merge;
  const read = () => store.run((q) => mergeExecutionSteps(q, item.id));
  let call = await read();
  if (call && isOpenExecution(call.state)) {
    const signal = AbortSignal.timeout(LOOK_MS);
    if (!(await lookHere(store, caps, mergeKind(caps), call, signal))) return pendingMergeOutcome();
    call = await read();
  }
  if (!call || call.result?.seen) return null;
  if (isOpenExecution(call.state)) return pendingMergeOutcome();
  if (call.state === "done") {
    if (call.result?.merged) return mergedOutsideLane(store, item, caps);
    if (!call.result?.looked || call.result.outcome === "queued") return null;
    await reverifyAfterCall(merge, call, jobId);
    return { kind: "returned" };
  }
  return askAboutCall(merge, call);
}

async function askAboutCall(
  { store, item, caps }: MergeContext,
  call: MergeExecution,
): Promise<MergeStep> {
  const { number, head } = call.input;
  const message = `Paws sent the merge of #${number} at ${head.slice(0, 7)} and got no answer. ${call.reason ?? ""}`;
  const asked = await store.transaction(function* (q) {
    yield* seeMergeSteps(q, call);
    return yield* askMergeHelpSteps(q, {
      ...{ itemId: item.id, now: caps.now(), session: caps.session, ask: caps.ask },
      body: `${message} Look at the pull request. Reply with guidance to continue, or stop the task.`,
    });
  });
  if (!asked) return { kind: "failed", reason: "merge", message };
  await caps.voice.flush();
  return { kind: "asked" };
}

/* Why: GitHub does not show the merge that Paws may have sent, so the merge fails closed: Closeout checks the head again
 * before the lane does, and the item keeps its place.
 */
async function reverifyAfterCall(
  { store, item, caps }: MergeContext,
  call: MergeExecution,
  jobId: number,
): Promise<void> {
  const now = caps.now();
  const job = await store.transaction(function* (q) {
    yield* seeMergeSteps(q, call);
    yield* applyWorkItemEventSteps(q, item.id, "reverify_requested", { now });
    return yield* enqueueJobOnceSteps(q, {
      queue: JOB_KIND.reverify,
      jobKey: `reverify:restart:${item.id}:${jobId}`,
      payload: { itemId: item.id },
      now,
    });
  });
  if (job.inserted) emitJobReady(store);
  journal(`item ${item.key} re-verifies: its merge call may have been in flight`);
}

async function dependencyWait(
  store: Db,
  item: WorkItemRecord,
  caps: MergeCapabilities,
  read?: { blockers: readonly string[] | null },
): Promise<MergeStep | null> {
  const blockers = read ? read.blockers : await store.run((q) => caps.dependencyHold(q, item.id));
  if (blockers === null) return null;
  const what = blockers.length ? blockers.join(", ") : "a blocking issue";
  const message = `${item.key}: waiting for ${what}`;
  await store.run((q) =>
    caps.voice.status(q, item, message, `${item.id}:merge-dependencies:${what}`),
  );
  return { kind: "wait", message, queued: true, reason: "dependencies" };
}

async function recheckChanged(
  store: Db,
  item: WorkItemRecord,
  caps: MergeCapabilities,
  worktree: string,
): Promise<boolean> {
  const acceptedHead = (await store.run((q) => getWorkItemSteps(q, item.id)))?.acceptedHead ?? null;
  if (acceptedHead === null) return false;
  const accepted = await store.run((q) => closeoutPolicyDigestsSteps(q, item.id, acceptedHead));
  if (accepted === null) return false;
  const current = await caps.policyDigests(item, worktree);
  if (current === null || "ok" in current || current.digest === "") return false;
  if (accepted.digest === current.digest) return false;
  return accepted.recheck !== current.recheck;
}

async function mergeFacts(
  store: Db,
  itemId: string,
  pull: PullFacts,
  read: PolicyRead,
  mainMoved: TaskMergeSettings["mainMoved"],
  risk: { head: string; approval: RiskApproval },
  now: number,
): Promise<MergeFacts> {
  const policy = read !== null && !("ok" in read) ? read : null;
  const { acceptedHead, accepted, carried, headVerdict } = await store.run(function* (q) {
    const head = (yield* getWorkItemSteps(q, itemId))?.acceptedHead ?? null;
    const isCarried =
      mainMoved !== "closeout" &&
      head !== null &&
      head !== pull.head &&
      (yield* carriedAcceptForSteps(q, itemId, pull.head)) === head;
    return {
      acceptedHead: head,
      accepted: head === null ? null : yield* closeoutPolicyDigestsSteps(q, itemId, head),
      carried: isCarried,
      headVerdict: isCarried ? yield* closeoutPolicyDigestsSteps(q, itemId, pull.head) : null,
    };
  });
  const { readiness } = pull;
  if (
    readiness.outcome === "ci_failed" ||
    readiness.outcome === "ready" ||
    readiness.unresolvedThreads !== undefined
  )
    await store.run((q) => clearWaitSteps(q, itemId, "ci", now));
  return {
    head: pull.head,
    headMoved: readiness.outcome === "sha_moved",
    accept:
      acceptedHead === null ||
      (accepted !== null && accepted.decision !== "accepted") ||
      (headVerdict !== null && headVerdict.decision !== "accepted")
        ? null
        : {
            head: carried ? pull.head : acceptedHead,
            policyDigest: accepted?.digest ?? null,
            recheckDigest: accepted?.recheck ?? null,
          },
    policyDigest: policy?.digest ?? null,
    recheckDigest: policy?.recheck ?? null,
    ...(read !== null && "ok" in read ? { policyUnreadable: read.message } : {}),
    containsMain: pull.containsMain,
    ...(pull.apart === undefined ? {} : { apart: pull.apart }),
    ci:
      readiness.outcome === "ci_failed"
        ? "failed"
        : readiness.outcome === "ready" || readiness.unresolvedThreads !== undefined
          ? "green"
          : "pending",
    unresolvedThreads: readiness.unresolvedThreads ?? 0,
    protection:
      pull.review === "required"
        ? "review_required"
        : pull.review === "changes_requested"
          ? "changes_requested"
          : pull.review === "unreadable"
            ? "unreadable"
            : "satisfied",
    riskApproval:
      pull.head === risk.head || (carried && risk.head === acceptedHead)
        ? risk.approval
        : "missing",
  };
}

async function holdForRisk(
  store: Db,
  item: WorkItemRecord,
  caps: MergeCapabilities,
  published: MergePublication,
): Promise<MergeStep> {
  await store.run((q) => leaveMergeQueueSteps(q, item.id));
  await store.run((q) => wakeMergesBehindSteps(q, caps.now()));
  return caps.askRiskApproval(item, published);
}

async function reverify(
  { store, item, caps }: MergeContext,
  step: Extract<SerialMergeStep, { kind: "reverify" }>,
  jobId: number,
): Promise<void> {
  const job = await store.transaction(function* (q) {
    yield* applyWorkItemEventSteps(q, item.id, "reverify_requested", { now: caps.now() });
    return yield* enqueueJobOnceSteps(q, {
      queue: JOB_KIND.reverify,
      jobKey: `reverify:${item.id}:${step.head}:merge:${jobId}`,
      payload: { itemId: item.id },
      now: caps.now(),
    });
  });
  if (job.inserted) emitJobReady(store);
  await store.run((q) => wakeMergesBehindSteps(q, caps.now()));
  if (step.rebased)
    await store.run((q) =>
      caps.voice.status(
        q,
        item,
        `Rebased onto main ${step.base.slice(0, 7)}, re-verifying.`,
        `${item.id}:rebased:${step.head}`,
      ),
    );
}

function failure(turn: LaneTurn, step: SerialMergeStep): string {
  if (step.kind === "failed") return step.message;
  if (turn.kind === "stopped") return turn.result.message ?? turn.result.outcome;
  if (turn.kind === "blocked" && turn.block === "ci_failed") return turn.pull.readiness.message;
  return step.kind;
}
