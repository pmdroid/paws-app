import { answerWaitSteps } from "./wait-answers";
import { answerStoppedBlockersSteps } from "./stopped-blockers";
import { applyVmRetrySteps } from "./vm-retry";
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
  agentFacts,
  agentTurnStageSteps,
  applyWorkItemEventSteps,
  enqueueJobOnceSteps,
  failWorkItemSteps,
  getPublishedHeadSteps,
  recordLocalTestSteps,
  getWorkItemSteps,
  hasLiveJobSteps,
  pendingItemJobSteps,
  runPendingJobNowSteps,
  heldHandoffsSteps,
  listCloseoutRecoveriesSteps,
  listWorkItemEventRowsSteps,
  markHandoffsCarriedSteps,
  REVIEWER_MODEL_REASON,
  pendingAnswerHandoffsSteps,
  recordReviewRepliesSteps,
  saveCheckpointSteps,
  setQuestionHandoffVersionSteps,
  setRetryAnswerSteps,
  unreportedReviewRepliesSteps,
  applyWorkCommandSteps,
  commandInstance,
  type HeldHandoff,
  type Q,
  type Steps,
  type Db,
} from "../db";
import {
  findOpenQuestionSteps,
  getVisualReviewSteps,
  handoffNote,
  type AnswerEffects,
  type StoredQuestion,
} from "../questions";
import {
  RETRY_CLOSEOUT,
  RETRY_REVIEW,
  retriesCloseout,
  rewrittenRestart,
} from "./closeout-recovery";
import { MERGE_REVIEW_REASON, retriesMerge } from "../merge";
import { worktreeBranch } from "./sources";
import {
  CONTINUE_FROM_TIP,
  GONE_AGENT_REASON,
  SAVED_WORK_REASON,
  UNCHANGING_ERROR_REASON,
} from "./unchanging-error";
import {
  FOREIGN_COMMITS_REASON,
  KEEP_FOREIGN_COMMITS,
  RESET_FOREIGN_COMMITS,
} from "./attribution-return";
import { RECOVERY_BUDGET_REASON, recoveryRetryAgent } from "./recovery-budget";
import { AGENT_HUNG_REASON, AGENT_HUNG_STOP, MISSING_MODEL_REASON } from "./runner-wait";
import { recordVisualReviewContinueSteps, visualReviewHandoffSteps } from "./visual-review";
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

function* noEffect(): Steps<void> {}

type VerifyInput = { now: number; key?: string };

export function* verifyAgainSteps(q: Q, question: StoredQuestion, input: VerifyInput) {
  if ((yield* findOpenQuestionSteps(q, question.sessionId))?.itemId === question.itemId) return;
  const item = yield* getWorkItemSteps(q, question.itemId);
  if (item?.state !== "awaiting_input") return;
  if (input.key === "runner-wait") {
    if (item.cancelRequested || item.currentRunId !== question.runId) return;
    yield* applyVmRetrySteps(q, question, item, input.now);
  }
  yield* applyWorkItemEventSteps(q, item.id, "reverify_requested", { now: input.now });
  const retry = input.key === "retry-closeout";
  if (item.checkpoint)
    yield* saveCheckpointSteps(q, item.id, {
      ...item.checkpoint,
      phase: "verifying",
      ...(retry ? { localTestHead: undefined } : {}),
    });
  if (input.key === "runner-wait") {
    if (yield* hasLiveJobSteps(q, item.id, input.now)) return;
    const parked = yield* pendingItemJobSteps(q, JOB_KIND.reverify, item.id);
    if (parked) return yield* runPendingJobNowSteps(q, parked.id, input.now);
  }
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
  },
): AnswerEffects {
  function* restartWithAnswers(
    q: Q,
    question: StoredQuestion,
    body: string,
    jobKey: string,
    held: readonly HeldHandoff[] = [],
    freshRun = false,
    recoveryAgent?: string,
  ): Steps<void> {
    const item = yield* getWorkItemSteps(q, question.itemId);
    if (!item) return;
    const pending = yield* pendingAnswerHandoffsSteps(q, item.id, question.sessionId, [
      "visual-review",
      "runner-wait",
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
      yield* applyVmRetrySteps(q, question, item, input.now);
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
  /* Security: A reply is guidance for the agent. It never bypasses a check: that is decided on
   * the item page.
   */
  function* closeoutHelp(q: Q, question: StoredQuestion): Steps<void> {
    if (question.reason === "draft_ci") {
      const item = yield* getWorkItemSteps(q, question.itemId);
      if (item?.checkpoint?.wipCommit && question.answer === "Run on the VM this time")
        yield* recordLocalTestSteps(q, item.id, item.checkpoint.wipCommit);
      yield* verifyAgainSteps(q, question, { now: input.now, key: "draft-ci" });
      return;
    }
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
    if (
      question.reason !== MERGE_REVIEW_REASON &&
      (yield* answerWaitSteps(q, question, input.now, commandInstance(store)))
    )
      return;
    const replies = (yield* unreportedReviewRepliesSteps(q, question.itemId)).filter(
      (reply) => reply.restartKey === `ci-help:${question.id}`,
    );
    if (question.reason === "budget_spent" && /^\s*stop\b/i.test(question.answer ?? "")) {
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
    if (foreign && answer === RESET_FOREIGN_COMMITS.toLowerCase()) {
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
    if ((yield* findOpenQuestionSteps(q, question.sessionId))?.itemId === question.itemId) return;
    yield* mergeAcceptedWorkSteps(q, question.itemId, { now: input.now });
  }
  function* timeLimit(q: Q, question: StoredQuestion): Steps<void> {
    if ((question.answer ?? "").trim().toLowerCase() === TIME_LIMIT_MERGE.toLowerCase()) {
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
      const held = yield* heldHandoffsSteps(q, question.itemId);
      if (plain && held.length === 0 && question.reason === TIME_LIMIT_VERIFYING_REASON)
        yield* verifyAgainSteps(q, question, { now: input.now });
      else yield* resume(q, question, held, "", true);
      return;
    }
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
  function* visualReview(q: Q, question: StoredQuestion): Steps<void> {
    const review = yield* getVisualReviewSteps(q, question.id);
    if (review?.kind !== "continue") return;
    yield* recordVisualReviewContinueSteps(q, question, input.now);
    const item = yield* getWorkItemSteps(q, question.itemId);
    if (!item) return;
    yield* restartSteps(q, item, {
      reason: "review",
      body: (yield* visualReviewHandoffSteps(q, question.id)) ?? "",
      jobKey: `resume:answer:${question.id}`,
      now: input.now,
    });
  }
  function* agentHung(q: Q, question: StoredQuestion): Steps<void> {
    if (question.answer?.trim().toLowerCase() !== AGENT_HUNG_STOP.toLowerCase()) {
      yield* resume(q, question);
      return;
    }
    const item = yield* getWorkItemSteps(q, question.itemId);
    if (item?.state === "awaiting_input")
      yield* applyWorkItemEventSteps(q, item.id, "pause", { now: input.now });
  }
  function* askedFrom(q: Q, question: StoredQuestion) {
    const events = yield* listWorkItemEventRowsSteps(q, question.itemId);
    return events.find((event) => event.kind === "ask" && event.payloadDigest === question.id)
      ?.fromState;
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
    const item = yield* getWorkItemSteps(q, question.itemId);
    if (
      (question.reason === UNCHANGING_ERROR_REASON ||
        question.reason.startsWith(`${SAVED_WORK_REASON}:`)) &&
      (yield* askedFrom(q, question)) === "queued"
    ) {
      if (item && !item.cancelRequested)
        yield* applyWorkCommandSteps(
          q,
          {
            type: "cancel",
            itemId: item.id,
            requestedAt: input.now,
            source: item.issue?.provider ?? "dashboard",
          },
          input.now,
          undefined,
          {},
          commandInstance(store),
          { ready: false },
        );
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
    split: function* (q, question) {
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
      if (question.reason === GONE_AGENT_REASON) {
        const answer = question.answer?.trim().toLowerCase();
        const agent = answer && agentFacts(q, answer) ? answer : undefined;
        if (agent) yield* resume(q, question, [], "", true, agent);
        else if (answer === "retry" || answer === "stop")
          yield* outOfMemory(q, question, "its agent was no longer installed");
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
        const agent = recoveryRetryAgent(q, question);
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
        const from = yield* askedFrom(q, question);
        if (from === "queued" || from === "running" || from === "recovering")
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
      yield* verifyAgainSteps(q, question, { now: input.now, key: "runner-wait" });
    },
    "time-limit": timeLimit,
    agent: resume,
    clarification: function* (q, question) {
      if (yield* answerWaitSteps(q, question, input.now, commandInstance(store))) return;
      if (!(yield* answerStoppedBlockersSteps(q, question, input.now, commandInstance(store))))
        yield* resume(q, question);
    },
    repository: resume,
    "ci-help": mergeHelp,
    "closeout-help": closeoutHelp,
    "push-outage": noEffect,
    "policy-outage": noEffect,
  };
}
