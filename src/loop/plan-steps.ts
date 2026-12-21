import type { UpdatePlanHook } from "../acp";
import type { RepositoryBinding } from "../core";
import {
  getRunSteps,
  getWorkItemRepositorySteps,
  getWorkItemSteps,
  markRunSteps,
  restart,
  restartsSinceHumanTurnSteps,
  savePlanProposalSteps,
  type Db,
  type Q,
  type Steps,
  type WorkItemRecord,
} from "../db";
import { activitySession } from "./item-reads";
import { askSteps } from "./operations";
import { parsePlanResult, planOptions, planProposalBody } from "./plan-proposal";
import type { LinearSessionProgress } from "./session-progress";

export type PlanStepState = {
  readonly store: Db;
  readonly now: () => number;
  readonly flush: () => Promise<void>;
  readonly stopped: (itemId: string) => Promise<boolean>;
  readonly assertJobCurrent: (itemId: string) => Promise<void>;
  readonly delegationIssueId: (item: WorkItemRecord) => Promise<string | null>;
};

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
): Promise<void> {
  let plan: ReturnType<typeof parsePlanResult>;
  try {
    plan = parsePlanResult(body);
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
  const sessionId = activitySession(item);
  if (!sessionId) throw new Error("A plan proposal requires a Linear session");
  // Work with no Linear issue keeps its steps in Paws, so its plan has no parent issue.
  const parentIssueId = (await state.delegationIssueId(item)) ?? item.linearIssueId;
  const repository = await state.store.run((q) => getWorkItemRepositorySteps(q, item.id));
  const now = state.now;
  await state.store.transaction((q) =>
    proposePlanSteps(q, item, runId, sessionId, parentIssueId, repository, plan, now),
  );
  await state.flush();
}

export function* proposePlanSteps(
  q: Q,
  item: WorkItemRecord,
  runId: string,
  sessionId: string,
  parentIssueId: string | null,
  repository: RepositoryBinding | null,
  proposed: ReturnType<typeof parsePlanResult>,
  now: () => number,
): Steps<void> {
  const current = yield* getWorkItemSteps(q, item.id);
  if (current?.state !== "running" || current.cancelRequested || current.currentRunId !== runId)
    throw new Error("The task changed before its plan could be proposed");
  const inPaws = parentIssueId === null;
  // A Linear project needs a Linear team, so work in Paws keeps only the steps.
  const plan = inPaws ? { summary: proposed.summary, drafts: proposed.drafts } : proposed;
  const asked = yield* askSteps(
    q,
    { itemId: item.id, runId, sessionId, version: current.version },
    "plan-approval",
    planProposalBody(item.key, plan, inPaws),
    { options: planOptions(plan.drafts.length, plan.project !== undefined), now: now() },
  );
  yield* savePlanProposalSteps(q, {
    questionId: asked.question.id,
    itemId: item.id,
    parentIssueId: (plan.project ? item.linearIssueId : null) ?? parentIssueId,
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
