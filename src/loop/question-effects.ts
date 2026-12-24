import { IMPLEMENTERS } from "../config";
import { mergeAcceptedWorkSteps } from "./accepted-work";
import { SLOW_CI_REASON } from "./merge-jobs";
import { askSteps, restartSteps } from "./operations";
import {
  JOB_KIND,
  OUT_OF_MEMORY_REASON,
  RUNNER_OVERLOADED_REASON,
  TIME_LIMIT_CONTINUE,
  TIME_LIMIT_IN_TURN_CLOSEOUT_REASON,
  TIME_LIMIT_MERGE,
  TIME_LIMIT_VERIFYING_REASON,
  type StageLimits,
} from "../core";
import { startFreshBudgetSteps } from "./time-budget";
import { ROUTE_ESCALATION_REASON, answerRouteEscalationSteps } from "./route-escalation";
import { answerSplitSteps } from "./issue-split";
import {
  agentTurnStageSteps,
  announceLinearTurnSteps,
  applyLinearTurnsSteps,
  applyWorkItemEventSteps,
  completePlanTaskSteps,
  enqueueJobOnceSteps,
  enqueueOutboxOnceSteps,
  failWorkItemSteps,
  getPlanProposalSteps,
  getPublishedHeadSteps,
  getWorkItemSteps,
  hasLiveJobSteps,
  heldHandoffsSteps,
  listCloseoutRecoveriesSteps,
  listWorkItemEventRowsSteps,
  markHandoffsCarriedSteps,
  pendingAnswerHandoffsSteps,
  recordReviewRepliesSteps,
  saveCheckpointSteps,
  savePlanProposalSteps,
  saveVisualReviewMarksSteps,
  setQuestionHandoffVersionSteps,
  setRetryAnswerSteps,
  unreportedReviewRepliesSteps,
  commandInstance,
  type HeldHandoff,
  type PlanProposal,
  type Q,
  type Steps,
  type VisualReviewMark,
  type Db,
} from "../db";
import {
  findOpenQuestionSteps,
  getVisualReviewSteps,
  handoffNote,
  pawsOnlySession,
  type AnswerEffects,
  type StoredQuestion,
} from "../questions";
import {
  PLAN_DISCARDED,
  PLAN_EDIT_QUESTION,
  planDecision,
  planEditHandoff,
  planOptions,
  planSavedResponse,
} from "./plan-proposal";
import { saveFollowUpsSteps } from "../follow-ups";
import {
  RETRY_CLOSEOUT,
  RETRY_REVIEW,
  retriesCloseout,
  rewrittenRestart,
} from "./closeout-recovery";
import { retriesMerge } from "../merge";
import { worktreeBranch } from "./sources";
import { answerRunnerRepositorySteps } from "./runner-repository";
import { CONTINUE_FROM_TIP, SAVED_WORK_REASON, UNCHANGING_ERROR_REASON } from "./unchanging-error";
import {
  FOREIGN_COMMITS_REASON,
  KEEP_FOREIGN_COMMITS,
  RESET_FOREIGN_COMMITS,
} from "./attribution-return";
import { RECOVERY_BUDGET_REASON, recoveryRetryAgent } from "./recovery-budget";
import {
  AGENT_HUNG_REASON,
  AGENT_HUNG_STOP,
  MISSING_MODEL_REASON,
  REVIEWER_MODEL_REASON,
} from "./runner-wait";
import { recordVisualReviewOutcomeSteps, visualReviewHandoffSteps } from "./visual-review";
import { replyListSection } from "./review-replies";
import {
  deliverFeedbackSteps,
  feedbackHandoff,
  hasFeedback,
  pendingFeedbackSteps,
  storedFeedbackReadsSteps,
} from "./pending-feedback";
import {
  NOTHING_TO_PUBLISH_REASON,
  completeWithoutPullSteps,
  completesWithoutPull,
  keepsPull,
} from "./nothing-to-publish";

function* consumeTurnSteps(q: Q, question: StoredQuestion): Steps<void> {
  if (question.answerEventKey === null) return;
  const item = yield* getWorkItemSteps(q, question.itemId);
  // Only a Linear session has turns to consume; work with no source answers in Paws alone.
  if (item?.sessionId === question.sessionId && !pawsOnlySession(item))
    yield* applyLinearTurnsSteps(q, question.sessionId, [question.answerEventKey], question.itemId);
}

type VerifyInput = { now: number; key?: string };

export function* verifyAgainSteps(q: Q, question: StoredQuestion, input: VerifyInput) {
  yield* consumeTurnSteps(q, question);
  if ((yield* findOpenQuestionSteps(q, question.sessionId))?.itemId === question.itemId) return;
  const item = yield* getWorkItemSteps(q, question.itemId);
  if (item?.state !== "awaiting_input") return;
  yield* applyWorkItemEventSteps(q, item.id, "reverify_requested", { now: input.now });
  const retry = input.key === "retry-closeout";
  if (item.checkpoint)
    yield* saveCheckpointSteps(q, item.id, {
      ...item.checkpoint,
      phase: "verifying",
      ...(retry ? { localTestHead: undefined } : {}),
    });
  yield* enqueueJobOnceSteps(q, {
    queue: JOB_KIND.reverify,
    jobKey: `${input.key ?? "time-limit"}:${question.id}`,
    payload: { itemId: item.id, ...(retry ? { retry: true } : {}) },
    now: input.now,
  });
}

type RetryInput = { now: number; answer?: string };

export function* retryCloseoutSteps(q: Q, question: StoredQuestion, input: RetryInput) {
  yield* setRetryAnswerSteps(q, question.id, input.answer ?? RETRY_CLOSEOUT);
  yield* verifyAgainSteps(q, question, { now: input.now, key: "retry-closeout" });
}

export function questionEffects(
  store: Db,
  input: {
    now: number;
    maxAwakeMs?: number | undefined;
    timeLimits?: (() => StageLimits) | undefined;
    redirect?: boolean;
    marks?: readonly VisualReviewMark[];
  },
): AnswerEffects {
  const consumeTurn = (q: Q, question: StoredQuestion) => consumeTurnSteps(q, question);
  function* restartWithAnswers(
    q: Q,
    question: StoredQuestion,
    body: string,
    jobKey: string,
    /** Handoffs the time limit held back, handed over before the answers. */
    held: readonly HeldHandoff[] = [],
    freshRun = false,
    recoveryAgent?: string,
  ): Steps<void> {
    const item = yield* getWorkItemSteps(q, question.itemId);
    if (!item) return;
    const pending = yield* pendingAnswerHandoffsSteps(q, item.id, question.sessionId, [
      "visual-review",
      "runner-wait",
      "runner-repository",
      "github-auth",
      "link",
      "push-outage",
      "policy-outage",
    ]);
    const handoffs = pending.map((entry) =>
      entry.id === question.id
        ? body
        : handoffNote({
            question: entry.body,
            options: entry.options ? JSON.parse(entry.options) : [],
            answer: entry.answer ?? "",
          }),
    );
    const answers = handoffs.length ? handoffs : [body];
    const reads = yield* storedFeedbackReadsSteps(q, item, input.now);
    const carried =
      reads === null ? null : yield* pendingFeedbackSteps(q, item, reads, input.now, { ci: false });
    const feedback = hasFeedback(carried) ? carried : null;
    const restarted = yield* restartSteps(q, item, {
      reason: "answer",
      body: [...held.map((entry) => entry.handoff), ...answers, feedbackHandoff([], feedback)]
        .filter((part) => part !== "")
        .join("\n\n"),
      jobKey,
      now: input.now,
      ...(freshRun ? { freshRun } : {}),
      ...(recoveryAgent ? { carried: { recoveryAgent } } : {}),
    });
    if (restarted !== null) {
      if (feedback !== null)
        yield* deliverFeedbackSteps(q, item, feedback, {
          jobKey,
          sessionId: question.sessionId,
          limit: 0,
          now: input.now,
        });
      yield* markHandoffsCarriedSteps(q, held);
      const version = (yield* getWorkItemSteps(q, item.id))!.version;
      for (const entry of pending) yield* setQuestionHandoffVersionSteps(q, entry.id, version);
    }
  }
  function* resume(
    q: Q,
    question: StoredQuestion,
    held: readonly HeldHandoff[] = [],
    replyList = "",
    freshRun = false,
    recoveryAgent?: string,
  ) {
    if (input.redirect && question.answerEventKey !== null)
      yield* announceLinearTurnSteps(q, question.sessionId, question.answerEventKey, input.now);
    else yield* consumeTurn(q, question);
    if ((yield* findOpenQuestionSteps(q, question.sessionId))?.itemId === question.itemId) return;
    yield* restartWithAnswers(
      q,
      question,
      [
        handoffNote({
          question: question.body,
          options: question.options,
          answer: question.answer ?? "",
        }),
        replyList,
      ]
        .filter((part) => part !== "")
        .join("\n\n"),
      `resume:answer:${question.id}`,
      held,
      freshRun,
      recoveryAgent,
    );
  }
  /** A reply is guidance for the agent. It never bypasses a check: that is decided on the item page. */
  function* closeoutHelp(q: Q, question: StoredQuestion): Steps<void> {
    const recovery = (yield* listCloseoutRecoveriesSteps(q, question.itemId)).find(
      (entry) => entry.questionId === question.id,
    );
    if (recovery === undefined) return;
    if (retriesCloseout(question)) {
      yield* retryCloseoutSteps(q, question, {
        now: input.now,
        ...(question.reason === "reviewer_fault" ? { answer: RETRY_REVIEW } : {}),
      });
      return;
    }
    const reviewerFault = question.reason === "reviewer_fault";
    const canStop =
      reviewerFault || (question.reason === "blocked_check" && question.options.includes("Stop"));
    if (canStop && question.answer?.trim().toLowerCase() === "stop") {
      yield* consumeTurn(q, question);
      const item = yield* getWorkItemSteps(q, question.itemId);
      if (item?.state === "awaiting_input")
        yield* failWorkItemSteps(
          q,
          item,
          reviewerFault ? "review" : "closeout",
          reviewerFault
            ? "Stopped after repeated reviewer failures."
            : "Stopped while Closeout was blocked.",
          input.now,
          {
            stoppedByAnswer: true,
          },
        );
      return;
    }
    const restartFrom = rewrittenRestart(recovery.summary, question.answer);
    const item = restartFrom ? yield* getWorkItemSteps(q, question.itemId) : null;
    if (restartFrom && item)
      yield* saveCheckpointSteps(q, item.id, { phase: "running", ...item.checkpoint, restartFrom });
    yield* consumeTurn(q, question);
    if ((yield* findOpenQuestionSteps(q, question.sessionId))?.itemId === question.itemId) return;
    const freshRun =
      question.reason === ROUTE_ESCALATION_REASON &&
      (yield* answerRouteEscalationSteps(q, question, input.now));
    yield* restartWithAnswers(
      q,
      question,
      handoffNote({ question: recovery.summary, answer: question.answer ?? "" }),
      `closeout-guidance:${question.id}`,
      [],
      freshRun,
    );
  }
  function* mergeHelp(q: Q, question: StoredQuestion): Steps<void> {
    const replies = (yield* unreportedReviewRepliesSteps(q, question.itemId)).filter(
      (reply) => reply.restartKey === `ci-help:${question.id}`,
    );
    if (question.reason === "budget_spent" && /^\s*stop\b/i.test(question.answer ?? "")) {
      yield* consumeTurn(q, question);
      yield* recordReviewRepliesSteps(q, {
        itemId: question.itemId,
        restartKey: `ci-help:${question.id}`,
        replies: [],
        now: input.now,
      });
      const item = yield* getWorkItemSteps(q, question.itemId);
      if (item?.state !== "awaiting_input") return;
      yield* failWorkItemSteps(
        q,
        item,
        "review",
        `Stopped after the fix rounds were spent, as asked. The work is on branch \`${item.branchName || worktreeBranch(item)}\`.`,
        input.now,
        { stoppedByAnswer: true },
      );
      return;
    }
    const foreign = question.reason === FOREIGN_COMMITS_REASON;
    const answer = (question.answer ?? "").trim().toLowerCase();
    // Keep verifies again, accepting the listed commits; Reset stops; a typed reply goes to the agent.
    if (foreign && answer === RESET_FOREIGN_COMMITS.toLowerCase()) {
      yield* consumeTurn(q, question);
      const item = yield* getWorkItemSteps(q, question.itemId);
      if (item?.state !== "awaiting_input") return;
      const head = yield* getPublishedHeadSteps(q, item.id);
      yield* failWorkItemSteps(
        q,
        item,
        "review",
        `Stopped, as asked, instead of building on someone else's commits. Paws doesn't force-push over them: reset \`${item.branchName || worktreeBranch(item)}\` to ${head ? `\`${head.slice(0, 12)}\`` : "Paws's last head"} on GitHub, then restart the task.`,
        input.now,
        { stoppedByAnswer: true },
      );
      return;
    }
    if (foreign && answer === KEEP_FOREIGN_COMMITS.toLowerCase()) {
      yield* verifyAgainSteps(q, question, { now: input.now, key: "keep-commits" });
      return;
    }
    if (question.reason === NOTHING_TO_PUBLISH_REASON && completesWithoutPull(question)) {
      yield* consumeTurn(q, question);
      yield* completeWithoutPullSteps(q, question.itemId, input.now);
      return;
    }
    if (question.reason === NOTHING_TO_PUBLISH_REASON && keepsPull(question)) {
      yield* verifyAgainSteps(q, question, { now: input.now, key: "keep-pull" });
      return;
    }
    if (!retriesMerge(question)) {
      yield* resume(q, question, [], replyListSection(replies));
      return;
    }
    yield* consumeTurn(q, question);
    if ((yield* findOpenQuestionSteps(q, question.sessionId))?.itemId === question.itemId) return;
    yield* mergeAcceptedWorkSteps(q, question.itemId, { now: input.now });
  }
  /**
   * Merge sends the accepted head to the merge queue without another turn. Continue, or a typed
   * reply, resumes the agent, or a stopped Closeout run, with a fresh budget. Stop ends the task;
   * the work stays.
   */
  function* timeLimit(q: Q, question: StoredQuestion): Steps<void> {
    if ((question.answer ?? "").trim().toLowerCase() === TIME_LIMIT_MERGE.toLowerCase()) {
      yield* consumeTurn(q, question);
      yield* mergeAcceptedWorkSteps(q, question.itemId, { now: input.now });
      return;
    }
    if (!/^\s*stop\b/i.test(question.answer ?? "")) {
      const plain =
        (question.answer ?? "").trim().toLowerCase() === TIME_LIMIT_CONTINUE.toLowerCase();
      const item = yield* getWorkItemSteps(q, question.itemId);
      yield* startFreshBudgetSteps(q, {
        itemId: question.itemId,
        sessionId: question.sessionId,
        key: question.id,
        maxAwakeMs: input.maxAwakeMs,
        limits: item ? input.timeLimits?.() : undefined,
        stage:
          question.reason === SLOW_CI_REASON
            ? undefined
            : question.reason === TIME_LIMIT_VERIFYING_REASON ||
                question.reason === TIME_LIMIT_IN_TURN_CLOSEOUT_REASON
              ? "closeout"
              : yield* agentTurnStageSteps(q, question.itemId),
        now: input.now,
      });
      // A review or comment restart the time limit cut off reaches the agent with the answer.
      const held = yield* heldHandoffsSteps(q, question.itemId);
      if (plain && held.length === 0 && question.reason === TIME_LIMIT_VERIFYING_REASON)
        yield* verifyAgainSteps(q, question, { now: input.now });
      else yield* resume(q, question, held, "", true);
      return;
    }
    yield* consumeTurn(q, question);
    const item = yield* getWorkItemSteps(q, question.itemId);
    if (item?.state !== "awaiting_input") return;
    yield* failWorkItemSteps(
      q,
      item,
      question.reason === SLOW_CI_REASON ? "merge" : "cap:time",
      `${question.reason === SLOW_CI_REASON ? "Stopped while GitHub CI was pending" : "Stopped at the time limit"}, as asked. The ${item.acceptedHead === null ? "work" : "accepted work"} is on branch \`${item.branchName || worktreeBranch(item)}\`.`,
      input.now,
      { stoppedByAnswer: true },
    );
  }
  /**
   * A Linear answer to a review question asked before the link ask. It never
   * approves: it restarts the item with the feedback, or asks whether to keep
   * going after the round limit. Screens are approved only on the item page.
   */
  function* visualReview(q: Q, question: StoredQuestion): Steps<void> {
    const review = yield* getVisualReviewSteps(q, question.id);
    if (review === null) return;
    if (input.marks) yield* saveVisualReviewMarksSteps(q, input.marks);
    const outcome = yield* recordVisualReviewOutcomeSteps(q, question, review, input.now);
    if (!input.marks) yield* consumeTurn(q, question);
    const item = yield* getWorkItemSteps(q, question.itemId);
    if (outcome === "asked" || !item) return;
    yield* restartSteps(q, item, {
      reason: "review",
      body: (yield* visualReviewHandoffSteps(q, question.id)) ?? "",
      jobKey: `resume:answer:${question.id}`,
      now: input.now,
    });
  }
  /**
   * Create completes the plan task and queues the filing, keyed on this
   * question so a redelivered answer files nothing twice. Discard completes it
   * with one response. A bare Edit asks what to change; any other reply is the
   * next planning turn.
   */
  function* planApproval(q: Q, question: StoredQuestion): Steps<void> {
    const proposal = yield* getPlanProposalSteps(q, question.id);
    const item = yield* getWorkItemSteps(q, question.itemId);
    if (proposal === null || item === null) return;
    yield* consumeTurn(q, question);
    if (item.state !== "awaiting_input" || item.cancelRequested) return;
    if ((yield* findOpenQuestionSteps(q, question.sessionId))?.itemId === question.itemId) return;
    const answer = question.answer ?? "";
    const project = proposal.project !== null;
    const decision = planDecision(answer, proposal.drafts.length, project);
    yield* setQuestionHandoffVersionSteps(q, question.id, 0);
    if (decision === "edit-ask") {
      const asked = yield* askSteps(
        q,
        { itemId: item.id, runId: null, sessionId: question.sessionId, version: item.version },
        "plan-approval",
        PLAN_EDIT_QUESTION,
        { options: planOptions(proposal.drafts.length, project), now: input.now },
      );
      yield* savePlanProposalSteps(q, {
        ...proposal,
        questionId: asked.question.id,
        now: input.now,
      });
      return;
    }
    if (decision === "edit") {
      yield* restartSteps(q, item, {
        reason: "answer",
        body: planEditHandoff(proposal.drafts, answer, proposal.project),
        jobKey: `plan-edit:${question.id}`,
        now: input.now,
      });
      return;
    }
    yield* completePlanTaskSteps(q, item.id, input.now);
    if (decision === "discard")
      yield* enqueueOutboxOnceSteps(q, {
        target: "linear",
        op: "activity",
        orderingKey: question.sessionId,
        idempotencyKey: `plan-discarded:${question.id}`,
        payload: {
          sessionId: question.sessionId,
          itemId: item.id,
          kind: "response",
          body: PLAN_DISCARDED,
        },
        now: input.now,
      });
    else if (proposal.parentIssueId === null) yield* savePlanStepsInPaws(q, question, proposal);
    else
      yield* enqueueOutboxOnceSteps(q, {
        target: "linear",
        op: project ? "linear.plan_project" : "linear.sub_issues",
        orderingKey: question.sessionId,
        idempotencyKey: `plan-create:${question.id}`,
        payload: {
          questionId: question.id,
          itemId: item.id,
          sessionId: question.sessionId,
          issueId: proposal.parentIssueId,
          identifier: item.linearIdentifier,
          ...(decision === "create-delegate" ? { delegate: true } : {}),
        },
        now: input.now,
      });
  }
  /**
   * Work with no Linear issue keeps its plan in Paws: each step becomes a proposed work item in
   * the plan's group, ordered by its blockers, for a person to start from the dashboard. The
   * answer's transaction saves them, and the question's key saves nothing twice.
   */
  function* savePlanStepsInPaws(
    q: Q,
    question: StoredQuestion,
    proposal: PlanProposal,
  ): Steps<void> {
    const saved = yield* saveFollowUpsSteps(q, {
      originItemId: question.itemId,
      kind: "plan",
      key: `plan:${question.id}`,
      drafts: proposal.drafts,
      runId: question.runId,
      now: input.now,
    });
    const item = yield* getWorkItemSteps(q, question.itemId);
    yield* enqueueOutboxOnceSteps(q, {
      target: "linear",
      op: "activity",
      orderingKey: question.sessionId,
      idempotencyKey: `plan-filed:${question.id}`,
      payload: {
        sessionId: question.sessionId,
        itemId: question.itemId,
        kind: "response",
        body: saved.ok
          ? planSavedResponse(item?.key ?? question.itemId, saved.items)
          : `Paws saved none of the steps: ${saved.refusal.message}`,
      },
      now: input.now,
    });
  }
  function* agentHung(q: Q, question: StoredQuestion): Steps<void> {
    if (question.answer?.trim().toLowerCase() !== AGENT_HUNG_STOP.toLowerCase()) {
      yield* resume(q, question);
      return;
    }
    yield* consumeTurn(q, question);
    const item = yield* getWorkItemSteps(q, question.itemId);
    if (item?.state === "awaiting_input")
      yield* applyWorkItemEventSteps(q, item.id, "pause", { now: input.now });
  }
  function* outOfMemory(
    q: Q,
    question: StoredQuestion,
    cause = "the runner ran out of memory",
  ): Steps<void> {
    if (!/^\s*stop\b/i.test(question.answer ?? "")) {
      yield* resume(q, question, [], "", question.reason === RECOVERY_BUDGET_REASON);
      return;
    }
    yield* consumeTurn(q, question);
    const item = yield* getWorkItemSteps(q, question.itemId);
    if (
      (question.reason === UNCHANGING_ERROR_REASON ||
        question.reason.startsWith(`${SAVED_WORK_REASON}:`)) &&
      item?.state === "queued"
    ) {
      yield* answerRunnerRepositorySteps(q, question, input.now, commandInstance(store), {
        ready: false,
      });
      return;
    }
    if (item?.state !== "awaiting_input") return;
    yield* failWorkItemSteps(
      q,
      item,
      "run_error",
      `Stopped after ${cause}, as asked. The work is on branch \`${item.branchName || worktreeBranch(item)}\`.`,
      input.now,
      { stoppedByAnswer: true },
    );
  }
  return {
    "plan-approval": planApproval,
    split: function* (q, question) {
      yield* consumeTurn(q, question);
      yield* answerSplitSteps(q, question, input.now);
    },
    "visual-review": visualReview,
    "runner-wait": function* (q, question) {
      if (question.reason === OUT_OF_MEMORY_REASON) {
        yield* outOfMemory(q, question);
        return;
      }
      if (question.reason === UNCHANGING_ERROR_REASON) {
        yield* outOfMemory(q, question, "an error waiting can't change");
        return;
      }
      if (question.reason.startsWith(`${SAVED_WORK_REASON}:`)) {
        const item = yield* getWorkItemSteps(q, question.itemId);
        const tip = question.reason.slice(SAVED_WORK_REASON.length + 1);
        if (
          item?.checkpoint &&
          question.answer?.trim().toLowerCase() === CONTINUE_FROM_TIP.toLowerCase()
        )
          yield* saveCheckpointSteps(q, item.id, { ...item.checkpoint, restartFrom: { tip } });
        yield* outOfMemory(q, question, "the branch no longer held the saved work");
        return;
      }
      if (question.reason === "retired_agent") {
        const answer = question.answer?.trim().toLowerCase();
        const agent = IMPLEMENTERS.find((name) => name === answer);
        if (agent) yield* resume(q, question, [], "", true, agent);
        else if (answer === "stop") yield* outOfMemory(q, question, "Grok is no longer supported");
        else
          yield* askSteps(
            q,
            { itemId: question.itemId, runId: question.runId, sessionId: question.sessionId },
            "runner-wait",
            question.body,
            { options: question.options, reason: question.reason, now: input.now },
          );
        return;
      }
      if (question.reason === RECOVERY_BUDGET_REASON) {
        const agent = recoveryRetryAgent(question);
        if (agent) yield* resume(q, question, [], "", true, agent);
        else yield* outOfMemory(q, question, "the runner recovery budget was spent");
        return;
      }
      if (question.reason === RUNNER_OVERLOADED_REASON) {
        yield* outOfMemory(q, question, "a Closeout check timed out on an overloaded runner");
        return;
      }
      if (question.reason === AGENT_HUNG_REASON) {
        yield* agentHung(q, question);
        return;
      }
      if (question.reason.startsWith(MISSING_MODEL_REASON)) {
        const item = yield* getWorkItemSteps(q, question.itemId);
        if (item?.state === "queued") return;
        const asked = (yield* listWorkItemEventRowsSteps(q, question.itemId)).find(
          (event) => event.kind === "ask" && event.payloadDigest === question.id,
        );
        if (asked?.fromState === "running" || asked?.fromState === "recovering")
          yield* resume(q, question);
        else yield* verifyAgainSteps(q, question, { now: input.now, key: "missing-model" });
        return;
      }
      if (question.reason === REVIEWER_MODEL_REASON) {
        const offered = question.options.map((o) => (typeof o === "string" ? o : o.value));
        const answer = (question.answer ?? "").trim().toLowerCase();
        const chosen = offered.find((option) => option.toLowerCase() === answer);
        if (chosen && chosen !== "Stop")
          return yield* verifyAgainSteps(q, question, { now: input.now, key: "reviewer-model" });
        yield* consumeTurn(q, question);
        const item = yield* getWorkItemSteps(q, question.itemId);
        if (item?.state !== "awaiting_input") return;
        if (!chosen)
          yield* askSteps(
            q,
            { itemId: item.id, runId: item.currentRunId, sessionId: question.sessionId },
            "runner-wait",
            `Reply with one of the options. ${question.body}`,
            { options: offered, reason: REVIEWER_MODEL_REASON, now: input.now },
          );
        else
          yield* failWorkItemSteps(
            q,
            item,
            "reverify",
            `Stopped because the reviewer model matched the implementation model, as asked. The work is on branch \`${item.branchName || worktreeBranch(item)}\`.`,
            input.now,
            { stoppedByAnswer: true },
          );
        return;
      }
      yield* consumeTurn(q, question);
      if ((yield* findOpenQuestionSteps(q, question.sessionId))?.itemId === question.itemId) return;
      const item = yield* getWorkItemSteps(q, question.itemId);
      if (item?.state !== "awaiting_input") return;
      yield* applyWorkItemEventSteps(q, item.id, "reverify_requested", { now: input.now });
      if (!(yield* hasLiveJobSteps(q, item.id, input.now)))
        yield* enqueueJobOnceSteps(q, {
          queue: JOB_KIND.reverify,
          jobKey: `runner-wait:${question.id}`,
          payload: { itemId: item.id },
          now: input.now,
        });
    },
    "time-limit": timeLimit,
    "runner-repository": function* (q, question) {
      yield* consumeTurn(q, question);
      yield* answerRunnerRepositorySteps(q, question, input.now, commandInstance(store), {
        ready: false,
      });
    },
    agent: resume,
    clarification: resume,
    repository: resume,
    "ci-help": mergeHelp,
    "closeout-help": closeoutHelp,
    // The workspace push outage question asks a person to look at GitHub; the item goes on.
    "push-outage": consumeTurn,
    "policy-outage": consumeTurn,
  };
}
