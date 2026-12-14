import type { UpdatePlanHook } from "../acp";
import { planningSettings } from "../config";
import type { RepositoryBinding } from "../core";
import {
  discardLinearTurnsSteps,
  emitJobReady,
  enqueueJobOnceSteps,
  getPlanProposalSteps,
  getRunSteps,
  getTaskSteps,
  getWorkItemRepositorySteps,
  getWorkItemSteps,
  completePlanTaskSteps,
  readSettingSteps,
  updateSettingSteps,
  latestPlanProposalIdSteps,
  listPendingLinearTurnsSteps,
  markRunSteps,
  readSettingSectionsSteps,
  restart,
  restartsSinceHumanTurnSteps,
  savePlanProposalSteps,
  type Db,
  type Q,
  type Steps,
  type WorkItemRecord,
} from "../db";
import type { AcceptedLinearEvent } from "../linear";
import { findOpenQuestionSteps, type StoredQuestion } from "../questions";
import { activitySession } from "./item-reads";
import { askSteps } from "./operations";
import {
  PLAN_QUIET_MS,
  parsePlanResult,
  parseProjectPlanResult,
  planDecision,
  planOptions,
  planProposalBody,
  PLAN_WITHHELD_QUESTION,
} from "./plan-proposal";
import type { LinearSessionProgress } from "./session-progress";

export const PLAN_QUIET_JOB = "linear.plan_quiet";
export const PLAN_HELD_KINDS: readonly string[] = ["plan-approval", "agent", "clarification"];

export type PlanStepState = {
  readonly store: Db;
  readonly now: () => number;
  readonly flush: () => Promise<void>;
  readonly stopped: (itemId: string) => Promise<boolean>;
  readonly assertJobCurrent: (itemId: string) => Promise<void>;
  readonly delegationIssueId: (item: WorkItemRecord) => Promise<string | null>;
  readonly publishable?: (itemId: string) => Promise<boolean>;
};

export async function isProjectPlan(state: PlanStepState, itemId: string): Promise<boolean> {
  const task = await state.store.run((q) => getTaskSteps(q, itemId));
  return task?.mode === "plan" && task.planScope === "project";
}

export async function holdPlanReply(
  state: PlanStepState,
  question: StoredQuestion,
  event: AcceptedLinearEvent,
) {
  if (!PLAN_HELD_KINDS.includes(question.kind)) return false;
  if (!(await isProjectPlan(state, question.itemId))) return false;
  if (question.kind === "plan-approval") {
    const proposal = await state.store.run((q) => getPlanProposalSteps(q, question.id));
    const decision = proposal && planDecision(event.body ?? "", proposal.drafts.length, true);
    const held = (
      await state.store.run((q) => listPendingLinearTurnsSteps(q, question.sessionId))
    ).filter((turn) => turn.eventKey !== event.dedupeKey);
    if (decision === "discard") {
      const keys = held.map((turn) => turn.eventKey);
      await state.store.transaction((q) => discardLinearTurnsSteps(q, question.sessionId, keys));
      return false;
    }
    if ((decision === "create" || decision === "create-delegate") && !held.length) return false;
  }
  await armPlanQuiet(state, question.sessionId, event.dedupeKey);
  return true;
}

export async function armPlanQuiet(
  state: PlanStepState,
  sessionId: string,
  key: string,
  from = state.now(),
): Promise<void> {
  const now = state.now();
  await state.store.transaction((q) =>
    enqueueJobOnceSteps(q, {
      queue: PLAN_QUIET_JOB,
      jobKey: `${PLAN_QUIET_JOB}:${sessionId}:${key}`,
      payload: { sessionId },
      runAt: from + PLAN_QUIET_MS,
      now,
    }),
  );
  emitJobReady(state.store);
}

export async function planningSessions(state: PlanStepState): Promise<boolean> {
  const sections = await state.store.run((q) => readSettingSectionsSteps(q, ["planning"]));
  return planningSettings(sections["planning"]).enabled;
}

export async function requestTaskClarification(
  state: PlanStepState,
  item: WorkItemRecord,
  runId: string,
  body: string,
): Promise<false> {
  const sessionId = activitySession(item);
  if (!sessionId) throw new Error("Task clarification requires a Linear session");
  const now = state.now;
  await state.store.transaction((q) =>
    requestTaskClarificationSteps(q, item, runId, sessionId, body, now),
  );
  await state.flush();
  return false;
}

export function* requestTaskClarificationSteps(
  q: Q,
  item: WorkItemRecord,
  runId: string,
  sessionId: string,
  body: string,
  now: () => number,
): Steps<void> {
  const current = yield* getWorkItemSteps(q, item.id);
  if (
    !current ||
    (current.state !== "running" && current.state !== "queued") ||
    current.cancelRequested
  )
    throw new Error("The task changed before clarification");
  yield* askSteps(
    q,
    { itemId: item.id, runId, sessionId, version: item.version },
    "clarification",
    body,
    {
      now: now(),
    },
  );
  yield* closeActiveRunSteps(q, runId, now());
}

export async function proposePlan(
  state: PlanStepState,
  item: WorkItemRecord,
  runId: string,
  body: string,
  handoff?: string,
  project = false,
): Promise<void> {
  let plan: ReturnType<typeof parsePlanResult>;
  try {
    plan = project ? parseProjectPlanResult(body) : parsePlanResult(body);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    await state.assertJobCurrent(item.id);
    const prefix = `plan-format:${item.id}:`;
    const retries = await state.store.run((q) => restartsSinceHumanTurnSteps(q, item.id, prefix));
    if (retries === 0) {
      await restart(state.store, item, {
        reason: "follow_up",
        body: [handoff, "Return the complete plan with these problems fixed:", error.message]
          .filter(Boolean)
          .join("\n\n"),
        jobKey: `${prefix}${runId}`,
        now: state.now(),
      });
    } else {
      await requestTaskClarification(
        state,
        item,
        runId,
        `The plan still has problems after one retry:\n\n${error.message}\n\nWhat should change in the plan?`,
      );
    }
    return;
  }
  if (state.publishable && !(await state.publishable(item.id))) {
    await requestTaskClarification(state, item, runId, PLAN_WITHHELD_QUESTION);
    return;
  }
  const sessionId = activitySession(item);
  if (!sessionId) throw new Error("A plan proposal requires a Linear session");
  const parentIssueId = (await state.delegationIssueId(item)) ?? item.linearIssueId;
  const repository = await state.store.run((q) => getWorkItemRepositorySteps(q, item.id));
  const now = state.now;
  await state.store.transaction((q) =>
    proposePlanSteps(q, item, runId, sessionId, parentIssueId, repository, plan, now),
  );
  await state.flush();
}

export function* withholdPlanSteps(
  q: Q,
  itemId: string,
  sessionId: string,
  now: number,
): Steps<boolean> {
  const item = yield* getWorkItemSteps(q, itemId);
  if (item?.state !== "awaiting_input" || item.cancelRequested) return false;
  if ((yield* findOpenQuestionSteps(q, sessionId))?.itemId !== itemId)
    yield* askSteps(
      q,
      { itemId, runId: null, sessionId, version: item.version },
      "clarification",
      PLAN_WITHHELD_QUESTION,
      { now },
    );
  return true;
}

const withheldKey = (questionId: string) => `plan.withheld:${questionId}`;

export function* markProposalWithheldSteps(q: Q, questionId: string): Steps<void> {
  yield* updateSettingSteps(q, withheldKey(questionId), () => "1");
}

export function* proposalWithheldSteps(q: Q, questionId: string): Steps<boolean> {
  return (yield* readSettingSteps(q, withheldKey(questionId))) !== null;
}

export function* planFilingHeldSteps(
  q: Q,
  itemId: string,
  sessionId: string,
  questionId: string,
): Steps<boolean> {
  if ((yield* latestPlanProposalIdSteps(q, itemId)) !== questionId) return true;
  if (yield* proposalWithheldSteps(q, questionId)) return true;
  const item = yield* getWorkItemSteps(q, itemId);
  if (item?.state === "completed") return false;
  return (
    item?.state !== "awaiting_input" ||
    item.cancelRequested ||
    (yield* findOpenQuestionSteps(q, sessionId))?.itemId === itemId
  );
}

export function* completeFiledPlanSteps(
  q: Q,
  itemId: string,
  questionId: string,
  sessionId: string,
  now: number,
): Steps<void> {
  if ((yield* latestPlanProposalIdSteps(q, itemId)) !== questionId) return;
  if ((yield* findOpenQuestionSteps(q, sessionId))?.itemId === itemId) return;
  const item = yield* getWorkItemSteps(q, itemId);
  if (item?.state === "awaiting_input" && !item.cancelRequested)
    yield* completePlanTaskSteps(q, itemId, now);
}

export function* proposePlanSteps(
  q: Q,
  item: WorkItemRecord,
  runId: string,
  sessionId: string,
  parentIssueId: string,
  repository: RepositoryBinding | null,
  plan: ReturnType<typeof parsePlanResult>,
  now: () => number,
): Steps<void> {
  const current = yield* getWorkItemSteps(q, item.id);
  if (current?.state !== "running" || current.cancelRequested || current.currentRunId !== runId)
    throw new Error("The task changed before its plan could be proposed");
  const asked = yield* askSteps(
    q,
    { itemId: item.id, runId, sessionId, version: current.version },
    "plan-approval",
    planProposalBody(item.linearIdentifier, plan),
    { options: planOptions(plan.drafts.length, plan.project !== undefined), now: now() },
  );
  yield* savePlanProposalSteps(q, {
    questionId: asked.question.id,
    itemId: item.id,
    parentIssueId: plan.project ? item.linearIssueId : parentIssueId,
    repository: repository ? `${repository.owner}/${repository.repo}` : null,
    drafts: plan.drafts,
    project: plan.project ?? null,
    now: now(),
  });
  yield* closeActiveRunSteps(q, runId, now());
}

export function planHook(
  state: PlanStepState,
  item: WorkItemRecord,
  progress: LinearSessionProgress | null,
): UpdatePlanHook | undefined {
  if (!progress) return undefined;
  return {
    update: async (steps) => {
      if (await state.stopped(item.id)) throw new Error("Plan updates are closed for this run");
      await progress.plan(steps);
      await state.flush();
    },
  };
}

export function* closeActiveRunSteps(
  q: Q,
  runId: string,
  now: number,
  status: "ended" | "lost" = "ended",
): Steps<void> {
  const run = yield* getRunSteps(q, runId);
  if (run && run.status === "active") yield* markRunSteps(q, runId, status, now);
}
