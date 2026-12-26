import type { UpdatePlanHook } from "../acp";
import { repositoryIdOf } from "../core";
import type { RepositoryBinding } from "../core";
import {
  getRunSteps,
  enqueueOutboxOnceSteps,
  type PlanProposal,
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
import { saveFollowUpsSteps } from "../follow-ups";
import { followUpSummary } from "./left-for-later";
import type { StoredQuestion } from "../questions";
import { questionSession } from "./item-reads";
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
  const sessionId = questionSession(item);
  if (!sessionId) throw new Error("Task clarification requires a session");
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
  const sessionId = questionSession(item);
  if (!sessionId) throw new Error("A plan proposal requires a session");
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
  const plan = inPaws ? { summary: proposed.summary, drafts: proposed.drafts } : proposed;
  const asked = yield* askSteps(
    q,
    { itemId: item.id, runId, sessionId, version: current.version },
    "plan-approval",
    planProposalBody(item.key, plan),
    { options: planOptions(plan.drafts.length), now: now() },
  );
  yield* savePlanProposalSteps(q, {
    questionId: asked.question.id,
    itemId: item.id,
    parentIssueId: (plan.project ? item.linearIssueId : null) ?? parentIssueId,
    repository: repository ? repositoryIdOf(repository) : null,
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

export function* savePlanStepsInPaws(
  q: Q,
  question: StoredQuestion,
  proposal: PlanProposal,
  now: number,
  checked?: { ids: readonly string[]; existing: ReadonlyMap<string, { completed: boolean }> },
) {
  const item = yield* getWorkItemSteps(q, question.itemId);
  if (!item || proposal.itemId !== item.id) throw new Error("Plan approval has no matching work");
  const previous = proposal.filed ?? proposal.projectFiled?.issues ?? [];
  const previousIssues = proposal.drafts.map((_, i) => {
    const id = checked?.ids[i];
    return previous[i]?.id ?? (id && checked?.existing.has(id) ? id : null);
  });
  const drafts = proposal.drafts.filter((_, i) => !previousIssues[i]);
  const saved = drafts.length
    ? yield* saveFollowUpsSteps(q, {
        originItemId: item.id,
        kind: "plan",
        key: `plan:${question.id}`,
        // Why: A manually completed issue may have no Paws item or future close event to release its dependents.
        drafts: proposal.drafts.map((draft) => ({
          ...draft,
          blockedBy: draft.blockedBy.filter((i) => {
            const id = previousIssues[i];
            return !id || !checked?.existing.get(id)?.completed;
          }),
        })),
        previousIssues,
        runId: question.runId,
        answeredBy: question.answeredBy,
        now,
      })
    : null;
  const body = [];
  if (drafts.length < proposal.drafts.length) body.push("Previously filed issues are unchanged.");
  if (saved?.ok) body.push(`Saved ${saved.items.length} steps under ${item.key} in Paws.`);
  if (saved) body.push(followUpSummary(saved, drafts));
  yield* enqueueOutboxOnceSteps(q, {
    target: "linear",
    op: "activity",
    orderingKey: question.sessionId,
    idempotencyKey: `plan-filed:${question.id}`,
    payload: {
      sessionId: question.sessionId,
      itemId: item.id,
      kind: "response",
      body: body.join("\n"),
    },
    now,
  });
}
