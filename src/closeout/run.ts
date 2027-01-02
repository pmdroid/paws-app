import { incrementCounter } from "../metrics";
import { journalCaught } from "../journal";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ZodError } from "zod";
import {
  CloseoutWaiting,
  isTransient,
  isTransientGitError,
  RunnerCommandRejectedError,
  VERIFY_STAGE_PREFIX,
} from "../core";
import { lastOutput } from "./check-record";
import { applyBypasses, bypassSummary, type CloseoutBypass } from "./bypass";
import { appendDecisionHistory, writeVerdictReport, type VerdictRecorder } from "./report";
import type { Reviewer } from "./reviewer";
import { summarizeReviewRounds, type ReviewRounds } from "./rounds";
import { formatEvidenceSummary, formatFixFeedback } from "./summary";
import {
  CLOSEOUT_GATE,
  type CandidateIdentity,
  type CloseoutItem,
  type CloseoutMirror,
  type DecisionDocument,
  type Finding,
  type GateOutcome,
  type GateResult,
  type ReviewFindings,
  type RuleApproval,
  type RulecheckEvaluation,
  type StoredReviewFinding,
} from "./types";
import { isSha, readHead, readRef } from "./worktree";
import {
  prepareReview,
  type AddReviewResult,
  createEvidenceStore,
  credentialSecrets,
  policyUnread,
  fixesLeft as readFixesLeft,
  preExistingFindings,
  retryBaseline as readRetryBaseline,
  reviewRecordsSince,
  setAsideUnreadableReviews,
  parseLocation,
  reviewRoundFindings,
  checksToRunNow,
  reviewRequirements,
  decision as decide,
  rulecheckPasses,
  run,
  scrubText,
  type CloseoutProgress,
  type CloseoutCommandPort,
  type CloseoutProgressIdentity,
  type CloseoutProgressStep,
  type CloseoutStepState,
  approvalRules,
  type PreviewApproval,
  type PublishedEvidence,
  DraftCiTimeout,
  DraftConflict,
  rulecheckRunner,
  type CiSource,
  type CiProvenance,
  type EvidenceRecord,
  type ReviewRecord,
  type TurnPass,
  type CarriedPass,
  type CloseoutRoute,
  type SinceRun,
  type PullRequestDraft,
} from "../closeout-spec";

export type EvaluateInput = {
  verifyStages?: import("../closeout-spec").VerifyStages;
  rulecheck?: RulecheckEvaluation;
  signal?: AbortSignal;
  checkoutExclusions?: readonly string[];
  worktree: string;
  mirror?: CloseoutMirror;
  taskId: string;
  base: string;
  head: string;
  candidate: CandidateIdentity;
  reviewer: Reviewer;
  pawsHome?: string;
  progress?: CloseoutProgress;
  commandRunner?: CloseoutCommandPort;
  retryBaseline?: readonly string[];
  bypasses?: readonly CloseoutBypass[];
  published?: () => Promise<readonly PublishedEvidence[]>;
  acceptanceJudgement?: () => Promise<import("../core").AcceptanceJudgement>;
  approvals?: () => readonly PreviewApproval[] | Promise<readonly PreviewApproval[]>;
  fromCi?: readonly CiSource[];
  fromTurn?: readonly TurnPass[];
  onTurnReused?: (ids: readonly string[]) => void;
  carried?: readonly CarriedPass[];
  since?: SinceRun;
  pullRequest?: () => Promise<PullRequestDraft | undefined>;
  policyAtBase?: boolean;
  route?: CloseoutRoute;
};

export type Evaluation = {
  rulecheck?: RulecheckEvaluation;
  outcome: "accepted" | "rejected" | "exhausted" | "blocked" | "invalid";
  exitCode: number | null;
  decision: DecisionDocument | null;
  error?: string;
  reviewFindings: ReviewFindings[];
  head: string;
  bypasses?: readonly CloseoutBypass[];
  reviewerFault?: string;
};

export type GateInput = {
  ciFailureDetails?: (ci: CiProvenance) => Promise<string[]>;
  rulecheck?: RulecheckEvaluation;
  verifyStages?: import("../closeout-spec").VerifyStages;
  rulecheckItemUrl?: string;
  signal?: AbortSignal;
  checkoutExclusions?: readonly string[];
  worktree: string;
  mirror?: CloseoutMirror;
  taskId: string;
  taskLabel?: string;
  base: string;
  head?: string;
  candidate: CandidateIdentity;
  reviewer: Reviewer;
  recorder?: VerdictRecorder;
  reportDir?: string;
  pawsHome?: string;
  progress?: CloseoutProgress;
  commandRunner?: CloseoutCommandPort;
  retryBaseline?: readonly string[];
  bypasses?: readonly CloseoutBypass[];
  published?: () => Promise<readonly PublishedEvidence[]>;
  acceptanceJudgement?: () => Promise<import("../core").AcceptanceJudgement>;
  approvals?: () => readonly PreviewApproval[] | Promise<readonly PreviewApproval[]>;
  fromCi?: readonly CiSource[];
  fromTurn?: readonly TurnPass[];
  onTurnReused?: (ids: readonly string[]) => void;
  carried?: readonly CarriedPass[];
  since?: SinceRun;
  pullRequest?: () => Promise<PullRequestDraft | undefined>;
  policyAtBase?: boolean;
  route?: CloseoutRoute;
};

const liveIdentity = new WeakMap<CloseoutProgress, CloseoutProgressIdentity>();

type RunningSteps = Map<string, { identity: CloseoutProgressIdentity; step: CloseoutProgressStep }>;

export async function evaluateCandidate(input: EvaluateInput): Promise<Evaluation> {
  if (input.progress) liveIdentity.delete(input.progress);
  const stopped = rejectedByRulecheck(input);
  if (stopped) return stopped;
  const running: RunningSteps = new Map();
  let native: Evaluation;
  try {
    native = await evaluateUnsealed(
      input.progress === undefined
        ? input
        : { ...input, progress: observe(input.progress, running) },
    );
  } catch (error) {
    // Why: The checks go on without this evaluation, so their steps and the progress stay open.
    if (error instanceof CloseoutWaiting) throw error;
    const retrying = isTransient(error);
    await stopRunning(input.progress, running, error, retrying);
    await seal(input.progress, retrying ? "running" : "blocked");
    throw error;
  }
  const evaluation = applyBypasses(native, input.bypasses ?? []);
  await seal(input.progress, evaluation.outcome);
  return recordRulecheck(input, evaluation);
}

async function stopRunning(
  progress: CloseoutProgress | undefined,
  running: RunningSteps,
  error: unknown,
  retrying: boolean,
): Promise<void> {
  if (progress === undefined) return;
  const message = scrub(error instanceof Error ? error.message : String(error));
  for (const { identity, step } of running.values()) {
    await progress.step(
      identity,
      retrying
        ? { ...step, cause: "retry", state: "pending", detail: `Retrying: ${message}` }
        : {
            ...step,
            cause: "result",
            state: "blocked",
            detail: `Stopped: ${message}`,
            finishedAt: Date.now(),
          },
    );
  }
}

function observe(progress: CloseoutProgress, running: RunningSteps): CloseoutProgress {
  const secrets = credentialSecrets();
  const text = (value: string): string => scrubText(value, secrets);
  const optional = (value: string | null): string | null => (value === null ? null : text(value));
  return {
    round: progress.round,
    previousFailedTests: progress.previousFailedTests,
    begin(identity) {
      liveIdentity.set(progress, identity);
      return progress.begin(identity);
    },
    step(identity, step) {
      liveIdentity.set(progress, identity);
      const scrubbed = {
        ...step,
        command: text(step.command),
        detail: optional(step.detail),
        timeoutReason: optional(step.timeoutReason),
        findings: optional(step.findings),
      };
      if (scrubbed.state === "running") running.set(step.id, { identity, step: scrubbed });
      else running.delete(step.id);
      return progress.step(identity, scrubbed);
    },
    output(identity, stepId, stream, chunk, truncated) {
      return progress.output(identity, stepId, stream, text(chunk), truncated);
    },
    finish(identity, decision) {
      liveIdentity.set(progress, identity);
      return progress.finish(identity, decision);
    },
  };
}

async function seal(progress: CloseoutProgress | undefined, decision: string): Promise<void> {
  if (progress === undefined) return;
  const identity = liveIdentity.get(progress);
  if (identity === undefined) return;
  await progress.finish(identity, decision);
}

async function evaluateUnsealed(input: EvaluateInput): Promise<Evaluation> {
  const taskError = assertTaskId(input.taskId);
  if (taskError) return failure("invalid", null, taskError, input.head);
  if (!isSha(input.base) || !isSha(input.head)) {
    return failure("invalid", null, "base and head must be commit ids", input.head);
  }

  const evidenceDir = evidencePath(input.taskId, input.pawsHome);
  const reviewFindings: ReviewFindings[] = [];
  const reviewAttempts = new Map<string, number>();
  const metrics: ReviewMetrics = new Map();
  const required = await reviewRequirements(
    decisionRepo(input),
    undefined,
    policyAt(input).policyCommit,
  );
  const order = required.ok ? required.reviewFirst : undefined;
  const ordered = required.ok ? required.ordered : undefined;
  const behind = ordered?.behind ?? [];
  const inTurn = (ids: readonly string[]) => ids.filter((id) => !behind.includes(id));
  const early = await startParallelReviews(
    input,
    required,
    evidenceDir,
    reviewFindings,
    reviewAttempts,
    metrics,
  );
  const progress =
    early && input.progress ? withoutReviewPlan(input.progress, early.gaps) : input.progress;
  const reuseRejections = new Map<string, string>();
  const freed = new Set<string>();
  const withheld = new Set<string>();
  const runFree = (ids: readonly string[]) => {
    for (const id of ids) freed.add(id);
    return runChecks(ids, {
      rulesDone: true,
      ...(progress ? { replan: withoutPlan(progress) } : {}),
    });
  };
  const runChecks = async (
    only?: readonly string[],
    options: {
      deferredDetail?: string;
      deferSetup?: boolean;
      rulesDone?: boolean;
      replan?: CloseoutProgress;
    } = {},
  ) =>
    run({
      signal: input.signal,
      checkoutExclusions: input.checkoutExclusions,
      repo: decisionRepo(input),
      base: input.base,
      ...policyAt(input),
      ...routeOf(input),
      verifyStages: input.verifyStages,
      head: input.head,
      gate: CLOSEOUT_GATE,
      task: input.taskId,
      candidate: input.candidate,
      evidenceDir,
      ...(input.retryBaseline !== undefined ? { retryBaseline: input.retryBaseline } : {}),
      bypassed: bypassesAt(input),
      ...(await publishedOf(input)),
      ...(input.pawsHome !== undefined ? { pawsHome: input.pawsHome } : {}),
      ...(progress !== undefined ? { progress: options.replan ?? progress } : {}),
      ...(input.commandRunner ? { commandRunner: input.commandRunner } : {}),
      ...(input.fromCi ? { fromCi: input.fromCi } : {}),
      ...(input.fromTurn ? { fromTurn: input.fromTurn } : {}),
      ...(input.onTurnReused ? { onTurnReused: input.onTurnReused } : {}),
      onReuseRejected(check, reason, detail) {
        incrementCounter("closeout.reuse_rejected", { check, reason });
        reuseRejections.set(check, detail);
      },
      ...(input.carried ? { carried: input.carried } : {}),
      ...(input.since ? { since: input.since } : {}),
      ...(await pullRequestOf(input)),
      ...(only ? { only } : {}),
      ...(options.deferredDetail ? { deferredDetail: options.deferredDetail } : {}),
      ...(options.deferSetup ? { deferSetup: true } : {}),
      ...(options.rulesDone ? { rulesDone: true } : {}),
      onPluginCheck: (id) => {
        freed.add(id);
      },
      onWithheld: (id) => {
        withheld.add(id);
      },
    });
  /* Why: The checks that come after a review can take long, and its verdict is known before them. */
  const publishAnswered = async (document: DecisionDocument) => {
    const items = document.items.filter(
      ({ kind, state }) => kind === "review" && (state === "passed" || state === "failed"),
    );
    if (items.length > 0)
      await publishReviews(input, { ...document, items }, reviewFindings, reviewAttempts, metrics);
  };
  const runFailed = (error: unknown): Evaluation => {
    if (
      input.signal?.aborted ||
      error instanceof DraftCiTimeout ||
      error instanceof DraftConflict ||
      isTransient(error)
    )
      throw error;
    journalCaught(error, "run.evaluateUnsealed.run", input.taskId);
    const message = error instanceof Error ? error.message : String(error);
    return failure("blocked", null, message, input.head);
  };
  let ran: DecisionDocument;
  try {
    if (order)
      ran = await runChecks(order.fast, { deferredDetail: DEFERRED_DETAIL, deferSetup: true });
    else if (behind.length > 0)
      ran = await runChecks(inTurn(ordered!.checks.map((item) => item.id)), {
        deferredDetail: BEHIND_DETAIL,
      });
    else ran = await runChecks();
  } catch (error) {
    const reviews: readonly string[] = await (early?.done ?? Promise.resolve(null)).then(
      () => [],
      (caughtError1: unknown) => {
        if (caughtError1 instanceof CloseoutWaiting) return caughtError1.executions;
        journalCaught(caughtError1, "run.evaluateUnsealed", input.taskId);
        return [];
      },
    );
    if (error instanceof CloseoutWaiting)
      throw new CloseoutWaiting([...error.executions, ...reviews]);
    return runFailed(error);
  }
  const filledEarly = await early?.done;
  if (filledEarly) return filledEarly;
  const unchecked = await uncheckedDecision(input, ran);
  if (unchecked) return unchecked;
  if (order && ordered) {
    // Why: The runner keeps a fast check back behind a failed one, also when that failure is bypassed.
    const fast = {
      behind,
      checks: ordered.checks.filter((item) => order.fast.includes(item.id)),
    };
    for (;;) {
      const free = checksLeft(input, fast, ran, { freed, withheld });
      if (free.length === 0) break;
      try {
        ran = await runFree(free);
      } catch (error) {
        return runFailed(error);
      }
      const uncheckedFast = await uncheckedDecision(input, ran);
      if (uncheckedFast) return uncheckedFast;
    }
  }
  if (order && order.later.length > 0) {
    let checked: DecisionDocument;
    try {
      checked = await decideAt(input);
    } catch (error) {
      return runFailed(error);
    }
    const started = early?.gaps.map((item) => item.id) ?? [];
    const held = withDeferred(
      withoutEmptyChangeReviews(withRanChecks(checked, ran)),
      (item) =>
        item.kind === "setup" ||
        order.later.includes(item.id) ||
        (item.kind === "review" && !started.includes(item.id)),
    );
    const unreadable = await loadReviewFindings(input, held, reviewFindings, reviewAttempts);
    if (unreadable) return unreadable;
    const stopped = finish(held, input.base, input.head, reviewFindings);
    if (
      held.items.some((item) => !order.later.includes(item.id) && heldBack(item)) &&
      applyBypasses(stopped, input.bypasses ?? []).outcome !== "accepted"
    ) {
      await publishReviews(input, held, reviewFindings, reviewAttempts, metrics);
      return stopped;
    }
    await publishAnswered(held);
    try {
      ran = await runChecks(inTurn(order.later));
    } catch (error) {
      return runFailed(error);
    }
    const uncheckedLater = await uncheckedDecision(input, ran);
    if (uncheckedLater) return uncheckedLater;
  }

  const first = withoutEmptyChangeReviews(ran);
  const unreadable = await loadReviewFindings(input, first, reviewFindings, reviewAttempts);
  if (unreadable) return unreadable;
  let current = first;
  const reviewed = [...(early?.gaps ?? [])];
  let judgedReviews = reviewed.length === 0;
  const unsaved = new Map<string, CloseoutItem>();
  const noteUnsaved = (document: DecisionDocument) => {
    for (const item of document.items)
      if (item.kind === "verify" && (item.state === "invalid" || item.state === "stale"))
        unsaved.set(item.id, item);
  };
  noteUnsaved(ran);
  for (;;) {
    // Why: A check may wait for a review, so a passed review can free checks, and those more reviews.
    const free =
      judgedReviews && ordered ? checksLeft(input, ordered, current, { freed, withheld }) : [];
    if (free.length > 0) {
      await publishAnswered(current);
      try {
        ran = await runFree(free);
      } catch (error) {
        return runFailed(error);
      }
      const uncheckedFreed = await uncheckedDecision(input, ran);
      if (uncheckedFreed) return uncheckedFreed;
      noteUnsaved(ran);
      current = withUnsaved(withoutEmptyChangeReviews(ran), unsaved);
      continue;
    }
    const gaps = reviewGaps(current).filter(
      (item) => !reviewed.some((entry) => entry.id === item.id),
    );
    if (gaps.length === 0 && judgedReviews) {
      await publishReviews(input, current, reviewFindings, reviewAttempts, metrics);
      return finish(current, input.base, input.head, reviewFindings);
    }
    const filled =
      gaps.length === 0
        ? null
        : await addReviewEvidence(
            input,
            gaps,
            reviewFindings,
            reviewAttempts,
            metrics,
            evidenceDir,
            progressIdentity(input.taskId, current),
          );
    if (filled) return filled;
    reviewed.push(...gaps);
    judgedReviews = true;

    let judged: DecisionDocument;
    try {
      judged = await decideAt(input);
    } catch (error) {
      if (isTransient(error)) throw error;
      journalCaught(error, "run.evaluateUnsealed.decide", input.taskId);
      const message = error instanceof Error ? error.message : String(error);
      const detail = scrub(message);
      for (const item of reviewed) {
        const found = reviewFindings.find((entry) => entry.itemId === item.id);
        await noteReview(
          input,
          progressIdentity(input.taskId, current),
          item.id,
          "result",
          "blocked",
          detail,
          found ? findingText(found) : null,
          item.attempt ?? reviewAttempts.get(item.id) ?? null,
          null,
          metrics.get(item.id),
        );
      }
      return failure("blocked", null, detail, input.head);
    }
    const uncheckedJudged = await uncheckedDecision(input, judged);
    if (uncheckedJudged) return uncheckedJudged;
    for (const item of judged.items) {
      const detail = reuseRejections.get(item.id);
      if (detail && item.state !== "skipped") {
        item.withoutReuse ??= item.message;
        item.message += ` ${detail}`;
      }
    }
    current = withUnsaved(withoutEmptyChangeReviews(judged), unsaved);
  }
}

export async function runCloseoutGate(input: GateInput): Promise<GateResult> {
  let head = input.head;
  if (!head) {
    try {
      head = await currentHead(input);
    } catch (error) {
      journalCaught(error, "run.runCloseoutGate.readHead", input.taskId);
      const message = error instanceof Error ? error.message : String(error);
      return finalResult(input, "invalid", 0, 0, "", null, message);
    }
  }

  const evaluation = await evaluateCandidate({ ...input, head });
  if (input.reportDir) {
    await appendDecisionHistory(input.reportDir, {
      evaluation: 1,
      exitCode: evaluation.exitCode,
      decision: evaluation.decision,
      ...(evaluation.rulecheck ? { rulecheck: evaluation.rulecheck } : {}),
      ...(evaluation.error ? { error: evaluation.error } : {}),
    });
  }
  const outcome: GateOutcome = evaluation.outcome === "rejected" ? "exhausted" : evaluation.outcome;
  return finalResult(input, outcome, 0, 1, head, evaluation);
}

export async function decideCloseoutGate(input: GateInput): Promise<GateResult> {
  let head = input.head;
  if (!head) {
    try {
      head = await currentHead(input);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return finalResult(input, "invalid", 0, 0, "", null, message);
    }
  }
  const candidate = { ...input, head };
  const evaluation =
    rejectedByRulecheck(candidate) ?? recordRulecheck(candidate, await decideRecorded(candidate));
  /* Why: The recorded round ended as failed, and its stored outcome decides whether the commit may merge. An approved
   * bypass changes that outcome without a new round, so the result closes the round again.
   */
  if (
    input.progress &&
    evaluation.decision &&
    evaluation.outcome === "accepted" &&
    evaluation.bypasses?.length
  )
    liveIdentity.set(input.progress, progressIdentity(input.taskId, evaluation.decision));
  if (input.reportDir) {
    await appendDecisionHistory(input.reportDir, {
      evaluation: 1,
      exitCode: evaluation.exitCode,
      decision: evaluation.decision,
      ...(evaluation.rulecheck ? { rulecheck: evaluation.rulecheck } : {}),
      ...(evaluation.error ? { error: evaluation.error } : {}),
    });
  }
  const outcome: GateOutcome = evaluation.outcome === "rejected" ? "exhausted" : evaluation.outcome;
  return finalResult(input, outcome, 0, 1, head, evaluation);
}

async function decideRecorded(input: EvaluateInput): Promise<Evaluation> {
  const taskError = assertTaskId(input.taskId);
  if (taskError) return failure("invalid", null, taskError, input.head);
  if (!isSha(input.base) || !isSha(input.head)) {
    return failure("invalid", null, "base and head must be commit ids", input.head);
  }
  let judged: DecisionDocument;
  try {
    judged = await decideAt(input);
  } catch (error) {
    if (isTransient(error)) throw error;
    const message = error instanceof Error ? error.message : String(error);
    return failure("blocked", null, scrub(message), input.head);
  }
  const moved = await headUnmoved(input);
  if (moved) return failure("blocked", exitOf(judged.decision), moved, input.head);
  if (judged.gate !== CLOSEOUT_GATE) {
    return failure("invalid", exitOf(judged.decision), "decision gate is not beforePR", input.head);
  }
  const decision = withoutEmptyChangeReviews(judged);
  const findings: ReviewFindings[] = [];
  const attempts = new Map<string, number>();
  const unreadable = await loadReviewFindings(input, decision, findings, attempts);
  if (unreadable) return unreadable;
  await publishReviews(input, decision, findings, attempts, new Map());
  return applyBypasses(finish(decision, input.base, input.head, findings), input.bypasses ?? []);
}

async function loadReviewFindings(
  input: EvaluateInput,
  first: DecisionDocument,
  reviewFindings: ReviewFindings[],
  reviewAttempts: Map<string, number>,
): Promise<Evaluation | null> {
  const evidenceDir = evidencePath(input.taskId, input.pawsHome);
  let records;
  try {
    records = await reviewRecordsSince(evidenceDir, []);
  } catch (error) {
    journalCaught(error, "run.reviewOutputUnreadable", input.taskId);
    const required = await reviewRequirements(
      decisionRepo(input),
      undefined,
      policyAt(input).policyCommit,
    );
    const setAside = required.ok
      ? await setAsideUnreadableReviews(
          evidenceDir,
          required.items.map((item) => item.id),
        ).catch((caughtError: unknown) => {
          journalCaught(caughtError, "run.setAsideUnreadableReviews", input.taskId);
          return [];
        })
      : [];
    if (
      setAside.length === 0 &&
      !first.items.some((item) => item.kind === "review" && item.state === "failed")
    )
      return null;
    const detail = `review output unreadable: ${error instanceof Error ? error.message : String(error)}`;
    return { ...failure("blocked", null, detail, input.head), reviewerFault: detail };
  }
  for (const item of first.items) {
    if (item.kind !== "review" || reviewFindings.some((entry) => entry.itemId === item.id))
      continue;
    const record = records.findLast(
      (entry) =>
        entry.head === input.head &&
        entry.policyDigest === first.policy.digest &&
        entry.itemId === item.id &&
        entry.attempt === item.attempt,
    );
    if (!record) {
      if (item.state === "failed") {
        const detail = `review output unreadable for ${item.id}: no readable findings for attempt ${item.attempt}`;
        journalCaught(new Error(detail), "run.reviewOutputUnreadable", input.taskId);
        return { ...failure("blocked", null, detail, input.head), reviewerFault: detail };
      }
      continue;
    }
    const preExisting = await preExistingFindings(
      decisionRepo(input),
      input.base,
      input.head,
      record.findings,
    );
    reviewFindings.push({
      itemId: item.id,
      findings: record.findings,
      preExisting,
      issueMatch: record.issueMatch,
    });
    reviewAttempts.set(item.id, record.attempt);
  }
  return null;
}

async function pullRequestOf(input: EvaluateInput): Promise<{ pullRequest?: PullRequestDraft }> {
  const draft = await input.pullRequest?.();
  return draft ? { pullRequest: draft } : {};
}

async function publishedOf(input: EvaluateInput): Promise<{
  published?: readonly PublishedEvidence[];
  acceptanceJudgement?: import("../core").AcceptanceJudgement;
  approvals?: readonly PreviewApproval[];
}> {
  const published = await input.published?.();
  const approvals = await input.approvals?.();
  return {
    acceptanceJudgement: await input.acceptanceJudgement?.(),
    ...(published ? { published } : {}),
    ...(approvals ? { approvals } : {}),
  };
}

export function snapshotRetryBaseline(taskId: string, pawsHome?: string): Promise<string[]> {
  return readRetryBaseline(evidencePath(taskId, pawsHome));
}

export async function readReviewRounds(
  taskId: string,
  baseline: readonly string[],
  pawsHome?: string,
  order?: (head: string) => number,
): Promise<ReviewRounds> {
  return summarizeReviewRounds(
    await reviewRecordsSince(evidencePath(taskId, pawsHome), baseline),
    order,
  );
}

export async function storedReviewFindings(
  taskId: string,
  order: (head: string) => number,
  pawsHome?: string,
): Promise<StoredReviewFinding[]> {
  const findings = await reviewRoundFindings(evidencePath(taskId, pawsHome), order);
  return findings.map((finding) => {
    const location = parseLocation(finding.location);
    return {
      reviewId: finding.itemId,
      severity: finding.severity,
      location: finding.location,
      path: location?.path ?? null,
      explanation: finding.explanation,
      status: finding.status,
    };
  });
}

export async function reviewRecordsAt(
  taskId: string,
  head: string,
  pawsHome?: string,
): Promise<Array<{ itemId: string; attempt: number; findings: Finding[] }>> {
  return (await taskReviewRecords(taskId, pawsHome))
    .filter((record) => record.head === head)
    .map(({ itemId, attempt, findings }) => ({ itemId, attempt, findings }));
}

export async function taskReviewRecords(
  taskId: string,
  pawsHome?: string,
): Promise<
  Array<
    Pick<ReviewRecord, "itemId" | "base" | "head" | "policyDigest" | "attempt" | "findings"> & {
      carried: boolean;
    }
  >
> {
  const records = await reviewRecordsSince(evidencePath(taskId, pawsHome), []);
  return records.map((record) => ({
    itemId: record.itemId,
    base: record.base,
    head: record.head,
    policyDigest: record.policyDigest,
    attempt: record.attempt,
    carried: record.carried !== undefined,
    findings: record.findings.map((finding) => ({
      severity: finding.severity,
      location: scrub(finding.location),
      explanation: scrub(finding.explanation),
      evidence: scrub(finding.evidence),
    })),
  }));
}

function waivedIds(evaluation: Evaluation): Set<string> {
  return new Set(evaluation.bypasses?.flatMap((approval) => [...approval.checkIds]) ?? []);
}

async function heldRules(input: GateInput, evaluation: Evaluation): Promise<Map<string, string>> {
  const failed = (evaluation.decision?.items ?? []).filter(
    (item) => item.kind === "rule" && (item.state === "failed" || item.state === "exhausted"),
  );
  if (failed.length === 0) return new Map();
  let rules;
  try {
    rules = await approvalRules(decisionRepo(input), policyAt(input).policyCommit);
  } catch (error) {
    journalCaught(error, "run.heldRules.approvalRules", input.taskId);
    return new Map();
  }
  const waived = waivedIds(evaluation);
  return new Map(
    rules
      .filter((rule) => failed.some((item) => item.id === rule.id) && !waived.has(rule.id))
      .map((rule) => [rule.id, rule.summary]),
  );
}

async function ruleApprovals(
  input: GateInput,
  evaluation: Evaluation,
  held: ReadonlyMap<string, string>,
): Promise<RuleApproval[]> {
  const approvals: RuleApproval[] = [];
  for (const item of evaluation.decision?.items ?? []) {
    const summary = held.get(item.id);
    if (summary === undefined) continue;
    approvals.push({
      id: item.id,
      summary,
      message: item.message,
      ...(item.attempt === undefined ? {} : { attempt: item.attempt }),
      feedback: await repairFeedback(input, evaluation, (id) => id === item.id),
    });
  }
  return approvals;
}

/* Why: The message of a failed check may only say how it ended. What it printed is in the log or the CI run of its newest attempt. */
async function withOutput(
  input: GateInput,
  decision: DecisionDocument,
  item: CloseoutItem,
): Promise<CloseoutItem> {
  if (item.state !== "failed" && item.state !== "exhausted") return item;
  if (!["command", "rule", "setup"].includes(item.kind)) return item;
  const root = evidencePath(input.taskId, input.pawsHome);
  const digest = decision.policy.digest;
  try {
    const last = (await createEvidenceStore({ root }).load()).records
      .flatMap((record) => (record.recordType === "command" ? [record] : []))
      .filter((record) => record.itemId === item.id && record.policyDigest === digest)
      .filter((record) => record.head === decision.head && record.base === decision.base)
      .toSorted((a, b) => b.attempt - a.attempt)[0];
    if (!last) return item;
    if (last.ci) {
      const output = last.ci.log ?? (await input.ciFailureDetails?.(last.ci))?.join("\n");
      return output ? { ...item, output: scrub(output) } : item;
    }
    const folder = path.join(root, "logs", digest?.replace(/^sha256:/, "") ?? "", decision.head);
    const file = path.join(folder, ...item.id.split("/"), `${last.attempt}.log`);
    return { ...item, output: lastOfBoth(scrub(await readFile(file, "utf8"))) };
  } catch (error) {
    journalCaught(error, "run.withOutput.read", input.taskId, "the check may not have run here");
    return item;
  }
}

/* Why: The log has all of stdout before stderr, so its end alone can miss a failure that stdout explains. */
function lastOfBoth(log: string): string {
  const split = log.lastIndexOf("\nSTDERR\n");
  const parts = [log.slice(0, split), log.slice(split + 1)].filter((part) => /\n\s*\S/.test(part));
  return parts
    .map((part) => lastOutput(part.trim(), 40 / parts.length, 4094 / parts.length))
    .join("\n");
}

async function repairFeedback(
  input: GateInput,
  evaluation: Evaluation,
  select: (id: string) => boolean = () => true,
): Promise<string> {
  const decision = evaluation.decision;
  if (decision === null) return evaluation.error ?? "closeout rejected the candidate";
  const waived = waivedIds(evaluation);
  const parts = [
    formatFixFeedback(
      {
        ...decision,
        items: decision.items.filter((item) => !waived.has(item.id) && select(item.id)),
      },
      evaluation.reviewFindings.filter((review) => select(review.itemId)),
    ),
  ];
  const root = evidencePath(input.taskId, input.pawsHome);
  let records: EvidenceRecord[] | undefined;
  for (const item of decision.items) {
    if (
      waived.has(item.id) ||
      !select(item.id) ||
      (item.kind !== "command" && item.kind !== "rule") ||
      item.state !== "failed" ||
      item.attempt === undefined
    )
      continue;
    if (item.kind === "command") {
      records ??= (await createEvidenceStore({ root }).load()).records;
      const stored = records.find(
        (record) =>
          record.recordType === "command" &&
          record.itemId === item.id &&
          record.policyDigest === decision.policy.digest &&
          record.head === decision.head &&
          record.base === decision.base &&
          record.attempt === item.attempt,
      );
      if (stored?.recordType === "command" && stored.ci) {
        if (stored.ci.run) parts.push(`See the CI run: ${stored.ci.run}`);
        const details = await input.ciFailureDetails?.(stored.ci).catch((error: unknown) => {
          journalCaught(error, "run.repairFeedback.ciFailureDetails", input.taskId);
          return [];
        });
        if (details?.length) parts.push(scrub(details.join("\n")));
        continue;
      }
    }
    const file = path.join(
      root,
      "logs",
      decision.policy.digest?.replace(/^sha256:/, "") ?? "",
      decision.head,
      ...item.id.split("/"),
      `${item.attempt}.log`,
    );
    try {
      parts.push(`${item.id} output:\n${scrub((await readFile(file, "utf8")).slice(-4000))}`);
    } catch (caughtError2) {
      journalCaught(caughtError2, "run.repairFeedback.push", input.taskId);
      parts.push(`${item.id} log is unavailable.`);
    }
  }
  const check = evaluation.rulecheck;
  if (check?.outcome === "findings" && !rulecheckPasses(check, check.mode)) {
    parts.push(...check.findings.map(rulecheckRunner.remediation));
    if (check.findingsOmitted) parts.push(`${check.findingsOmitted} more Rulecheck findings.`);
  }
  return parts.join("\n\n");
}

type ReviewMetrics = Map<string, { durationMs: number; tokens: number | null }>;

const DEFERRED_DETAIL = "Runs after the reviews and fast checks pass";
const DEFERRED = { state: "skipped", message: DEFERRED_DETAIL, unrun: true } as const;
const BEHIND_DETAIL = "Runs after the checks it waits for";
const ANSWERED_DETAIL = "Answered, and counts once the other reviews have answered too";

async function uncheckedDecision(
  input: EvaluateInput,
  ran: DecisionDocument,
): Promise<Evaluation | undefined> {
  throwIfPolicyFetchFailed(ran);
  const moved = await headUnmoved(input);
  if (moved) return failure("blocked", exitOf(ran.decision), moved, input.head);
  if (ran.gate !== CLOSEOUT_GATE) {
    return failure("invalid", exitOf(ran.decision), "decision gate is not beforePR", input.head);
  }
  return undefined;
}

/* Why: The runs before left these out or held them back. A command that was left out is due even with an
   earlier result, since a retry at the same commit asks for a new one. */
function checksLeft(
  input: EvaluateInput,
  ordered: { checks: Parameters<typeof checksToRunNow>[0]; behind: readonly string[] },
  current: DecisionDocument,
  { freed, withheld }: { freed: ReadonlySet<string>; withheld: ReadonlySet<string> },
): string[] {
  const bypassed = bypassesAt(input);
  const failed = current.items.filter(
    (item) =>
      ["setup", "command"].includes(item.kind) &&
      !["passed", "skipped", "waiting", "missing", "stale"].includes(item.state) &&
      (freed.has(item.id) || !ordered.behind.includes(item.id)) &&
      !bypassed.some((entry) => entry.checkIds.includes(item.id)),
  );
  if (failed.some((item) => item.kind === "setup")) return [];
  // Why: Nothing waits for GitHub CI once the work goes back to the agent anyway.
  const awaitsCi = (id: string) =>
    input.fromCi?.some((entry) => entry.id === id && "later" in entry) === true;
  const due = ordered.checks.filter((item) => {
    const row = current.items.find((entry) => entry.id === item.id);
    if (item.after === undefined || freed.has(item.id) || !row) return false;
    if (row.state === "exhausted" || row.stage?.visualReview === true) return false;
    if (row.state === "skipped" && row.message !== "setup failed") return false;
    if (item.kind === "command" && failed.length > 0 && awaitsCi(item.id)) return false;
    return (
      (item.kind === "verify" && row.state !== "passed") ||
      withheld.has(item.id) ||
      ordered.behind.includes(item.id) ||
      ["missing", "stale", "waiting"].includes(row.state)
    );
  });
  return checksToRunNow(ordered.checks, new Set(due.map((item) => item.id)), current, bypassed);
}

function heldBack(item: CloseoutItem): boolean {
  if (item.kind === "review" && (item.state === "missing" || item.state === "stale")) return false;
  return item.state !== "passed" && item.state !== "skipped" && item.state !== "waiting";
}

function withDeferred(
  document: DecisionDocument,
  deferred: (item: CloseoutItem) => boolean,
): DecisionDocument {
  const items = document.items.map((item) =>
    item.state === "waiting" ||
    (deferred(item) &&
      (item.state === "missing" || item.state === "stale") &&
      item.stage?.visualReview !== true)
      ? { id: item.id, kind: item.kind, ...DEFERRED }
      : item,
  );
  const decision = decisionOf(items);
  return { ...document, decision: decision === "accepted" ? document.decision : decision, items };
}

function withRanChecks(checked: DecisionDocument, ran: DecisionDocument): DecisionDocument {
  const items = checked.items.map((item) =>
    item.kind === "review" ? item : (ran.items.find((entry) => entry.id === item.id) ?? item),
  );
  return { ...checked, items };
}

/* Why: A plugin check that could not finish leaves no receipt, so reading again would lose its reason. */
function withUnsaved(
  document: DecisionDocument,
  unsaved: ReadonlyMap<string, CloseoutItem>,
): DecisionDocument {
  const items = document.items.map((item) =>
    item.state === "missing" && item.stage?.visualReview !== true
      ? (unsaved.get(item.id) ?? item)
      : item,
  );
  return { ...document, items };
}

async function decideAt(input: EvaluateInput): Promise<DecisionDocument> {
  return decide({
    checkoutExclusions: input.checkoutExclusions,
    repo: decisionRepo(input),
    base: input.base,
    ...policyAt(input),
    ...routeOf(input),
    verifyStages: input.verifyStages,
    head: input.head,
    gate: CLOSEOUT_GATE,
    task: input.taskId,
    candidate: input.candidate,
    evidenceDir: evidencePath(input.taskId, input.pawsHome),
    ...(input.retryBaseline !== undefined ? { retryBaseline: input.retryBaseline } : {}),
    bypassed: bypassesAt(input),
    ...(await publishedOf(input)),
  });
}

function bypassesAt(input: EvaluateInput): readonly CloseoutBypass[] {
  return (input.bypasses ?? []).filter(
    (entry) =>
      entry.taskId === input.taskId && entry.base === input.base && entry.head === input.head,
  );
}

async function startParallelReviews(
  input: EvaluateInput,
  required: Awaited<ReturnType<typeof reviewRequirements>>,
  evidenceDir: string,
  reviewFindings: ReviewFindings[],
  reviewAttempts: Map<string, number>,
  metrics: ReviewMetrics,
): Promise<{ gaps: CloseoutItem[]; done: Promise<Evaluation | null> } | undefined> {
  if (!required.ok) return undefined;
  const parallel = new Set(
    required.items.filter((item) => item.parallel || required.reviewFirst).map((item) => item.id),
  );
  if (parallel.size === 0) return undefined;
  let before: DecisionDocument;
  try {
    before = withoutEmptyChangeReviews(await decideAt(input));
  } catch (caughtError3) {
    if (isTransient(caughtError3)) throw caughtError3;
    journalCaught(caughtError3, "run.startParallelReviews.decide", input.taskId);
    return undefined;
  }
  const gaps = reviewGaps(before).filter(
    (item) => parallel.has(item.id) && !input.carried?.some((entry) => entry.id === item.id),
  );
  if (gaps.length === 0) return undefined;
  const done = addReviewEvidence(
    input,
    gaps,
    reviewFindings,
    reviewAttempts,
    metrics,
    evidenceDir,
    progressIdentity(input.taskId, before),
  );
  done.catch((caughtError4) => {
    if (caughtError4 instanceof CloseoutWaiting) return null;
    journalCaught(caughtError4, "run.startParallelReviews", input.taskId);
    return null;
  });
  return { gaps, done };
}

function withoutReviewPlan(
  progress: CloseoutProgress,
  reviews?: readonly CloseoutItem[],
): CloseoutProgress {
  return {
    round: progress.round,
    previousFailedTests: progress.previousFailedTests,
    begin: (identity) => progress.begin(identity),
    async step(identity, step) {
      if (step.kind === "review" && (reviews?.some((item) => item.id === step.id) ?? true)) return;
      await progress.step(identity, step);
    },
    output: (identity, stepId, stream, chunk, truncated) =>
      progress.output(identity, stepId, stream, chunk, truncated),
    finish: (identity, decision) => progress.finish(identity, decision),
  };
}

/* Why: The first run placed every step. A run for some of them must not move those. */
function withoutPlan(progress: CloseoutProgress): CloseoutProgress {
  const steps = withoutReviewPlan(progress);
  return { ...steps, step: (identity, step) => steps.step(identity, { ...step, ordinal: -1 }) };
}

function throwIfPolicyFetchFailed(decision: DecisionDocument): void {
  const unreadable = decision.message;
  if (
    decision.decision === "blocked" &&
    decision.items.length === 0 &&
    policyUnread(decision) &&
    unreadable !== undefined &&
    isTransientGitError(unreadable)
  )
    throw new PolicyFetchError(unreadable);
}

export class PolicyFetchError extends Error {
  override name = "PolicyFetchError";
}

/* Invariant: Every reviewer is asked before Closeout stops for one of them. What a reviewer said is recorded together
 * with the others, so none of it is lost when Closeout starts over, or when it ends because another review failed.
 */
async function addReviewEvidence(
  input: EvaluateInput,
  items: CloseoutItem[],
  reviewFindings: ReviewFindings[],
  reviewAttempts: Map<string, number>,
  metrics: ReviewMetrics,
  evidenceDir: string,
  identity: CloseoutProgressIdentity,
): Promise<Evaluation | null> {
  const answers: { item: CloseoutItem; record(): Promise<AddReviewResult> }[] = [];
  const waiting: string[] = [];
  let failed: Evaluation | null = null;
  for (const item of items) {
    // Why: A review that runs beside the checks has no step in their plan, so its start begins its round.
    await noteReview(
      input,
      identity,
      item.id,
      "round",
      "running",
      item.message,
      null,
      item.attempt ?? null,
    );
    const started = Date.now();
    let asked = false;
    try {
      const prepared = await prepareReview({
        checkoutExclusions: input.checkoutExclusions,
        repo: input.worktree,
        base: input.base,
        ...policyAt(input),
        head: input.head,
        gate: CLOSEOUT_GATE,
        task: input.taskId,
        itemId: item.id,
        candidate: input.candidate,
        evidenceDir,
        ...(input.retryBaseline !== undefined ? { retryBaseline: input.retryBaseline } : {}),
      });
      if (!prepared.ok) {
        answers.push({ item, record: async () => prepared });
        continue;
      }
      const { request, record } = prepared;
      asked = true;
      const result = await input.reviewer.review({
        worktree: request.worktree,
        taskId: input.taskId,
        itemId: request.item.id,
        issueMatch: request.item.issueMatch,
        base: request.base,
        head: request.head,
        policyDigest: request.policyDigest,
        round: request.round,
        candidate: {
          session: request.candidate.session,
          model: request.candidate.model,
          provider: request.candidate.provider,
        },
        ...(request.earlier?.length ? { earlier: request.earlier } : {}),
      });
      metrics.set(item.id, {
        durationMs: result.durationMs ?? Date.now() - started,
        tokens: result.tokens ?? null,
      });
      answers.push({
        item,
        record: () =>
          record({
            producer: {
              session: result.session,
              model: result.model,
              provider: result.provider,
              ...(result.requestedThrough ? { requestedThrough: result.requestedThrough } : {}),
            },
            findings: result.findings,
            ...(request.item.issueMatch !== "off" && result.issueMatch
              ? { issueMatch: result.issueMatch }
              : {}),
            artifacts: [],
          }),
      });
    } catch (error) {
      if (error instanceof CloseoutWaiting) {
        waiting.push(...error.executions);
        continue;
      }
      if (isTransient(error)) throw error;
      const refused = error instanceof RunnerCommandRejectedError || error instanceof ZodError;
      const measured = { durationMs: Date.now() - started, tokens: null };
      const blocked = await reviewFailed(input, identity, item, error, measured);
      failed ??= asked && !refused ? { ...blocked, reviewerFault: blocked.error } : blocked;
    }
  }
  if (waiting.length > 0 && !failed) {
    for (const { item } of answers)
      await noteReview(
        input,
        identity,
        item.id,
        "progress",
        "running",
        ANSWERED_DETAIL,
        null,
        item.attempt ?? null,
        null,
        metrics.get(item.id),
      );
    throw new CloseoutWaiting(waiting);
  }
  for (const { item, record } of answers) {
    let added;
    try {
      added = await record();
    } catch (error) {
      if (isTransient(error)) throw error;
      return await reviewFailed(input, identity, item, error, metrics.get(item.id));
    }
    if (!added.ok) {
      const detail = scrub(`${item.id}: ${added.message}`);
      const refreshed = withoutEmptyChangeReviews(
        await decide({
          checkoutExclusions: input.checkoutExclusions,
          repo: decisionRepo(input),
          base: input.base,
          ...policyAt(input),
          ...routeOf(input),
          verifyStages: input.verifyStages,
          head: input.head,
          gate: CLOSEOUT_GATE,
          task: input.taskId,
          candidate: input.candidate,
          evidenceDir,
          ...(input.retryBaseline !== undefined ? { retryBaseline: input.retryBaseline } : {}),
          ...(await publishedOf(input)),
        }),
      );
      if (refreshed.items.some((entry) => entry.state === "exhausted")) {
        await publishReviews(input, refreshed, reviewFindings, reviewAttempts, metrics);
        return finish(refreshed, input.base, input.head, reviewFindings);
      }
      await noteReview(
        input,
        identity,
        item.id,
        "result",
        "blocked",
        detail,
        null,
        item.attempt ?? null,
        null,
        metrics.get(item.id),
      );
      return failure("blocked", null, detail, input.head);
    }
    const findings = added.record.findings;
    const preExisting = await preExistingFindings(
      decisionRepo(input),
      input.base,
      input.head,
      findings,
    );
    reviewFindings.push({
      issueMatch: added.record.issueMatch,
      itemId: item.id,
      findings,
      ...(preExisting.length > 0 ? { preExisting } : {}),
    });
    reviewAttempts.set(item.id, added.record.attempt);
  }
  return failed;
}

async function reviewFailed(
  input: EvaluateInput,
  identity: CloseoutProgressIdentity,
  item: CloseoutItem,
  error: unknown,
  measured?: { durationMs: number; tokens: number | null },
): Promise<Evaluation & { error: string }> {
  journalCaught(error, "run.addReviewEvidence", input.taskId);
  const message = error instanceof Error ? error.message : String(error);
  const detail = scrub(
    `reviewer failed for ${item.id}: ${/invalid review findings/i.test(message) ? "review output unreadable: " : ""}${message}`,
  );
  const attempt = item.attempt ?? null;
  await noteReview(
    input,
    identity,
    item.id,
    "result",
    "blocked",
    detail,
    null,
    attempt,
    null,
    measured,
  );
  return { ...failure("blocked", null, detail, input.head), error: detail };
}

function progressIdentity(
  taskId: string,
  decision: { base: string; head: string; policy: { digest: string | null; path: string | null } },
): CloseoutProgressIdentity {
  return {
    taskId,
    base: decision.base,
    head: decision.head,
    policyDigest: decision.policy.digest ?? "",
    policyPath: decision.policy.path,
  };
}

async function noteReview(
  input: EvaluateInput,
  identity: CloseoutProgressIdentity,
  id: string,
  cause: CloseoutProgressStep["cause"],
  state: CloseoutStepState,
  detail: string,
  findings: string | null,
  attempt: number | null,
  reviewEvidencePath: string | null = null,
  measured?: { durationMs: number; tokens: number | null },
  marks?: Partial<CloseoutProgressStep>,
): Promise<void> {
  const running = state === "running" || state === "pending";
  await input.progress?.step(identity, {
    id,
    cause,
    kind: "review",
    state,
    command: "",
    detail: scrub(detail),
    attempt: attempt ?? 0,
    timeoutSeconds: null,
    startedAt: state === "running" ? Date.now() : null,
    finishedAt: running ? null : Date.now(),
    exitCode: null,
    timedOut: false,
    timeoutReason: null,
    truncated: false,
    logPath: null,
    evidencePath: reviewEvidencePath,
    findings: findings === null ? null : scrub(findings),
    ordinal: -1,
    ...measured,
    ...marks,
  });
}

async function publishReviews(
  input: EvaluateInput,
  decision: DecisionDocument,
  reviewFindings: ReviewFindings[],
  reviewAttempts: Map<string, number>,
  metrics: ReviewMetrics,
): Promise<void> {
  const identity = progressIdentity(input.taskId, decision);
  const required = await reviewRequirements(
    decisionRepo(input),
    undefined,
    policyAt(input).policyCommit,
  );
  const failOn = new Map(required.ok ? required.items.map((item) => [item.id, item.failOn]) : []);
  for (const item of decision.items) {
    if (item.kind === "verify") {
      const stage = item.stage;
      const findings = stage?.findings ?? [];
      const text = [
        findingText({ itemId: item.id, findings }),
        ...(stage?.evidence ?? []).map((ref) => `Evidence ${ref.id} · ${ref.sha256}`),
      ]
        .filter(Boolean)
        .join("\n");
      await noteReview(
        input,
        identity,
        item.id,
        reviewStepCause(item.state),
        reviewStepState(item.state),
        item.message,
        text || null,
        1,
        null,
        undefined,
        {
          command: `${VERIFY_STAGE_PREFIX}${stage?.displayName ?? item.id}`,
          // Why: A check without a result has no list, which is not the same as an empty one.
          findingSeverities: stage ? findings.map((f) => f.severity) : null,
        },
      );
      continue;
    }
    if (item.kind !== "review") continue;
    const found = reviewFindings.find((entry) => entry.itemId === item.id);
    const attempt = item.attempt ?? reviewAttempts.get(item.id);
    const reviewEvidencePath =
      attempt !== undefined && attempt > 0
        ? [
            "evidence",
            identity.policyDigest.replace(/^sha256:/, ""),
            identity.head,
            ...item.id.split("/"),
            `${attempt}.json`,
          ].join("/")
        : null;
    await noteReview(
      input,
      identity,
      item.id,
      reviewStepCause(item.state),
      reviewStepState(item.state),
      item.message,
      found ? findingText(found) : null,
      attempt ?? null,
      reviewEvidencePath,
      metrics.get(item.id),
      {
        ...(found ? { findingSeverities: found.findings.map((finding) => finding.severity) } : {}),
        findingLocations: found?.findings.map(({ location: at }) => (scrub(at) === at ? at : null)),
        failOn: failOn.get(item.id) ?? null,
        ...(found?.issueMatch
          ? {
              issueMatch: {
                ...found.issueMatch,
                block:
                  required.ok &&
                  required.items.some((r) => r.id === item.id && r.issueMatch === "block"),
              },
            }
          : {}),
        preExisting: found ? preExistingIndexes(found) : null,
      },
    );
  }
}

function preExistingIndexes(review: ReviewFindings): number[] {
  return review.findings.flatMap((finding, index) =>
    review.preExisting?.includes(finding) ? [index] : [],
  );
}

function reviewStepState(state: string): CloseoutStepState {
  if (state === "passed" || state === "failed" || state === "skipped" || state === "exhausted") {
    return state;
  }
  if (state === "missing" || state === "stale") return "pending";
  if (state === "waiting") return "skipped";
  return "blocked";
}

/* Why: Without a verdict that counts for this commit, a review has to run again, also when it once had one. */
function reviewStepCause(state: string): CloseoutProgressStep["cause"] {
  return reviewStepState(state) === "pending" ? "retry" : "result";
}

function findingText(review: ReviewFindings): string | null {
  if (review.findings.length === 0) return null;
  return scrub(
    review.findings
      .map(
        (finding) =>
          `${finding.severity} ${finding.location}: ${finding.explanation}${review.preExisting?.includes(finding) ? " (pre-existing, does not block)" : ""}`,
      )
      .join("\n"),
  );
}

function rulecheckSummary(check: RulecheckEvaluation): string {
  const count = check.findings.length + (check.findingsOmitted ?? 0);
  if (check.mode === "enforce" && check.baselineAllowed)
    return `rulecheck: ${count} findings allowed by new baseline entries (high-risk approval before merge)`;
  const mode = check.mode === "shadow" ? "monitor" : "fail";
  const reason = check.outcome === "unjudged" ? ` — unjudged: ${check.reason ?? "no verdict"}` : "";
  return `rulecheck: ${count} findings (${mode})${reason}`;
}

function recordRulecheck(input: EvaluateInput, evaluation: Evaluation): Evaluation {
  if (!input.rulecheck) return evaluation;
  const check = input.rulecheck;
  const rulecheck: RulecheckEvaluation = {
    ...check,
    findings: check.findings.map((finding) => ({
      ...finding,
      path: scrub(finding.path),
      ruleId: scrub(finding.ruleId),
      remediation: scrub(finding.remediation),
    })),
    stderrTail: scrub(check.stderrTail),
    version: check.version === null ? null : scrub(check.version),
    ...(check.reason === undefined ? {} : { reason: scrub(check.reason) }),
  };
  const { decision } = evaluation;
  return {
    ...evaluation,
    rulecheck,
    decision: decision && {
      ...decision,
      items: decision.items.concat({
        id: "rulecheck",
        kind: "rulecheck",
        state: rulecheckPasses(rulecheck, rulecheck.mode)
          ? "passed"
          : rulecheck.outcome === "findings"
            ? "failed"
            : "missing",
        message: rulecheckSummary(rulecheck),
      }),
    },
  };
}

function rejectedByRulecheck(input: EvaluateInput): Evaluation | undefined {
  const check = input.rulecheck;
  if (!check || rulecheckPasses(check, check.mode)) return undefined;
  const decision = check.outcome === "findings" ? "rejected" : "blocked";
  return recordRulecheck(
    input,
    finish(
      {
        specVersion: "0.1",
        decision,
        gate: CLOSEOUT_GATE,
        base: input.base,
        head: input.head,
        candidate: input.candidate,
        policy: { absent: false, path: null, digest: null },
        items: [],
        warnings: [],
      },
      input.base,
      input.head,
      [],
    ),
  );
}

function scrub(text: string): string {
  return scrubText(text, credentialSecrets());
}

function finish(
  decision: DecisionDocument,
  requestedBase: string,
  requestedHead: string,
  reviewFindings: Evaluation["reviewFindings"],
): Evaluation {
  reviewFindings = [
    ...reviewFindings,
    ...decision.items.flatMap((item) =>
      item.stage?.findings.length && item.state === "failed"
        ? [{ itemId: item.id, findings: item.stage.findings }]
        : [],
    ),
  ];
  const exitCode = exitOf(decision.decision);
  if (decision.base !== requestedBase || decision.head !== requestedHead) {
    const reason = decision.message ? ` (${scrub(decision.message)})` : "";
    return {
      ...failure(
        "blocked",
        exitCode,
        `decision commit ids do not match the candidate: decision base ${decision.base || "none"} head ${decision.head || "none"}, asked base ${requestedBase} head ${requestedHead}${reason}`,
        requestedHead,
      ),
      decision,
    };
  }
  if (decision.items.some((item) => item.state === "exhausted")) {
    return { outcome: "exhausted", exitCode, decision, reviewFindings, head: requestedHead };
  }
  const unsatisfied = decision.items.some(
    (item) => item.state !== "passed" && item.state !== "skipped",
  );
  if (decision.decision === "accepted" && unsatisfied) {
    return failure(
      "invalid",
      exitCode,
      "accepted decision contains an unsatisfied item",
      requestedHead,
    );
  }
  if (decision.decision === "accepted") {
    return { outcome: "accepted", exitCode, decision, reviewFindings, head: requestedHead };
  }
  if (decision.decision === "rejected") {
    return { outcome: "rejected", exitCode, decision, reviewFindings, head: requestedHead };
  }
  return { outcome: "blocked", exitCode, decision, reviewFindings, head: requestedHead };
}

function failure(
  outcome: Evaluation["outcome"],
  exitCode: number | null,
  error: string,
  head: string,
): Evaluation {
  return { outcome, exitCode, decision: null, error, reviewFindings: [], head };
}

function reviewGaps(decision: DecisionDocument): CloseoutItem[] {
  return decision.items.filter(
    (item) => item.kind === "review" && (item.state === "missing" || item.state === "stale"),
  );
}

const BLOCKING_STATES: readonly string[] = [
  "exhausted",
  "unsupported",
  "missing",
  "stale",
  "invalid",
  "untrusted",
  "independence",
];

function withoutEmptyChangeReviews(document: DecisionDocument): DecisionDocument {
  if (document.base !== document.head || document.message !== undefined) return document;
  const items = document.items.map((item) =>
    item.kind === "review" && ["missing", "stale", "waiting"].includes(item.state)
      ? {
          id: item.id,
          kind: item.kind,
          state: "skipped" as const,
          message: "no commits beyond base",
        }
      : item,
  );
  if (items.every((item, index) => item === document.items[index])) return document;
  return { ...document, decision: decisionOf(items), items };
}

function decisionOf(items: readonly CloseoutItem[]): DecisionDocument["decision"] {
  if (items.some((item) => BLOCKING_STATES.includes(item.state))) return "blocked";
  if (items.some((item) => item.state === "failed")) return "rejected";
  return items.some((item) => item.state === "waiting") ? "blocked" : "accepted";
}

function exitOf(name: DecisionDocument["decision"]): 0 | 1 | 3 {
  if (name === "accepted") return 0;
  if (name === "rejected") return 1;
  return 3;
}

async function fixesLeft(
  input: GateInput,
  head: string,
  decision: DecisionDocument | null,
): Promise<number | null> {
  const failed = (decision?.items ?? []).filter(
    (item) => item.state === "failed" && item.kind !== "rulecheck",
  );
  if (failed.length === 0) return null;
  try {
    return await readFixesLeft(
      {
        checkoutExclusions: input.checkoutExclusions,
        repo: decisionRepo(input),
        base: input.base,
        ...policyAt(input),
        head,
        gate: CLOSEOUT_GATE,
        task: input.taskId,
        candidate: input.candidate,
        evidenceDir: evidencePath(input.taskId, input.pawsHome),
        ...(input.retryBaseline !== undefined ? { retryBaseline: input.retryBaseline } : {}),
      },
      failed.map((item) => item.id),
    );
  } catch (error) {
    journalCaught(error, "run.fixesLeft", input.taskId);
    return null;
  }
}

export function evidencePath(taskId: string, pawsHome: string | undefined): string {
  const safe = taskId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 200);
  return path.join(pawsHome ?? tmpdir(), "closeout", "evidence", safe);
}

function assertTaskId(taskId: string): string | null {
  if (typeof taskId !== "string" || taskId.length === 0 || taskId.trim() !== taskId) {
    return "task id must be a nonblank string";
  }
  if (taskId.includes("\0") || taskId.startsWith("-")) {
    return "task id must not start with '-' or contain NUL";
  }
  if (Buffer.byteLength(taskId, "utf8") > 256) {
    return "task id must be at most 256 bytes";
  }
  return null;
}

type DecisionSource = { worktree: string; mirror?: CloseoutMirror };

function routeOf(input: Pick<EvaluateInput, "route">): { route?: CloseoutRoute } {
  return input.route ? { route: input.route } : {};
}

function policyAt(input: Pick<EvaluateInput, "base" | "policyAtBase">): { policyCommit?: string } {
  return input.policyAtBase ? { policyCommit: input.base } : {};
}

function decisionRepo(input: DecisionSource): string {
  return input.mirror?.path ?? input.worktree;
}

function currentHead(input: DecisionSource): Promise<string> {
  if (input.mirror?.head) return input.mirror.head();
  return input.mirror ? readRef(input.mirror.path, input.mirror.ref) : readHead(input.worktree);
}

async function headUnmoved(input: DecisionSource & { head: string }): Promise<string | null> {
  try {
    const actual = await currentHead(input);
    if (actual !== input.head)
      return input.mirror
        ? `${input.mirror.ref} moved while closeout ran`
        : "worktree HEAD changed while closeout ran";
    return null;
  } catch (error) {
    journalCaught(error, "run.headUnmoved.readHead", null);
    return error instanceof Error ? error.message : String(error);
  }
}

async function finalResult(
  input: GateInput,
  outcome: GateOutcome,
  fixAttempts: number,
  evaluations: number,
  head: string,
  evaluation: Evaluation | null,
  error?: string,
): Promise<GateResult> {
  const decision = evaluation?.decision ?? null;
  const reason = error ?? evaluation?.error;
  const summaryParts = [
    formatEvidenceSummary({
      outcome,
      taskId: input.taskId,
      ...(input.taskLabel ? { taskLabel: input.taskLabel } : {}),
      base: input.base,
      head,
      fixAttempts,
      evaluations,
      exitCode: evaluation?.exitCode ?? null,
      decision,
      rulecheck: outcome === "accepted" ? evaluation?.rulecheck : undefined,
      rulecheckItemUrl: input.rulecheckItemUrl,
    }),
  ];
  if (evaluation?.bypasses?.length) summaryParts.push(bypassSummary(evaluation.bypasses));
  if (error) summaryParts.push(error);
  if (evaluation?.error && evaluation.error !== error) summaryParts.push(evaluation.error);
  const held =
    evaluation && outcome !== "accepted"
      ? await heldRules(input, evaluation)
      : new Map<string, string>();
  const handoff =
    evaluation?.decision?.decision === "rejected"
      ? await repairFeedback(input, evaluation, (id) => !held.has(id))
      : undefined;
  const approvals = evaluation && held.size > 0 ? await ruleApprovals(input, evaluation, held) : [];
  const left = handoff === undefined ? null : await fixesLeft(input, head, decision);
  const result: GateResult = {
    ...(evaluation?.rulecheck ? { rulecheck: evaluation.rulecheck } : {}),
    ...(handoff ? { handoff, reviewFindings: evaluation?.reviewFindings } : {}),
    ...(left !== null ? { fixesLeft: left } : {}),
    outcome,
    taskId: input.taskId,
    base: input.base,
    head,
    fixAttempts,
    evaluations,
    exitCode: evaluation?.exitCode ?? null,
    decision: decision && {
      ...decision,
      items: await Promise.all(decision.items.map((item) => withOutput(input, decision, item))),
    },
    summary: summaryParts.join("\n"),
    ...(reason ? { error: reason } : {}),
    ...(evaluation?.bypasses ? { bypasses: evaluation.bypasses } : {}),
    ...(approvals.length > 0 ? { ruleApprovals: approvals } : {}),
    ...(outcome === "blocked" && evaluation?.reviewerFault
      ? { reviewerFault: evaluation.reviewerFault }
      : {}),
  };
  if (input.reportDir) {
    result.reportPath = await writeVerdictReport(input.reportDir, result);
  }
  if (input.recorder) await input.recorder.record(result);
  await seal(input.progress, outcome);
  return result;
}
