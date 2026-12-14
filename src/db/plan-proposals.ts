import { and, desc, eq, isNull } from "drizzle-orm";
import {
  validateSubIssueDrafts,
  type FiledSubIssue,
  type PlanProject,
  type PlanProjectFiled,
  type SubIssueDraft,
} from "../core";
import { type Q, type Steps, type Db } from "./db";
import { applyWorkItemEventSteps, cancelAdvancingJobsSteps, getWorkItemSteps } from "./items";
import { markRunSteps } from "./runs";
import { jsonText } from "./json-text";
import { getTaskModeSteps } from "./tasks";

/** The sub-issues one plan run proposed, keyed by the question that asks to file them. */
export type PlanProposal = {
  questionId: string;
  itemId: string;
  parentIssueId: string;
  repository: string | null;
  drafts: SubIssueDraft[];
  createdAt: number;
  filed: FiledSubIssue[] | null;
  filedAt: number | null;
  project: PlanProject | null;
  projectFiled: PlanProjectFiled | null;
};

type PlanProposalInput = {
  questionId: string;
  itemId: string;
  parentIssueId: string;
  repository: string | null;
  drafts: readonly SubIssueDraft[];
  project?: PlanProject | null;
  now: number;
};

export function* savePlanProposalSteps(q: Q, input: PlanProposalInput): Steps<PlanProposal> {
  const drafts = validateSubIssueDrafts(input.drafts);
  yield* q.exec(
    q.orm.insert(q.t.planProposal).values({
      questionId: input.questionId,
      itemId: input.itemId,
      parentIssueId: input.parentIssueId,
      repository: input.repository,
      drafts: drafts,
      project: input.project ?? null,
      createdAt: input.now,
    }),
  );
  return (yield* getPlanProposalSteps(q, input.questionId))!;
}

export async function savePlanProposal(store: Db, input: PlanProposalInput): Promise<PlanProposal> {
  return store.run((q) => savePlanProposalSteps(q, input));
}

export function* getPlanProposalSteps(q: Q, questionId: string): Steps<PlanProposal | null> {
  const { planProposal } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        questionId: planProposal.questionId,
        itemId: planProposal.itemId,
        parentIssueId: planProposal.parentIssueId,
        repository: planProposal.repository,
        drafts: jsonText(planProposal.drafts),
        createdAt: planProposal.createdAt,
        filed: jsonText(planProposal.filed),
        filedAt: planProposal.filedAt,
        project: jsonText(planProposal.project),
        projectFiled: jsonText(planProposal.projectFiled),
      })
      .from(planProposal)
      .where(eq(planProposal.questionId, questionId)),
  );
  return row === undefined
    ? null
    : {
        ...row,
        drafts: validateSubIssueDrafts(JSON.parse(row.drafts)),
        filed: row.filed === null ? null : (JSON.parse(row.filed) as FiledSubIssue[]),
        project: row.project === null ? null : (JSON.parse(row.project) as PlanProject),
        projectFiled:
          row.projectFiled === null ? null : (JSON.parse(row.projectFiled) as PlanProjectFiled),
      };
}

export function* latestPlanProposalIdSteps(q: Q, itemId: string): Steps<string | null> {
  const { planProposal } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ questionId: planProposal.questionId })
      .from(planProposal)
      .where(eq(planProposal.itemId, itemId))
      .orderBy(desc(planProposal.createdAt), desc(planProposal.questionId))
      .limit(1),
  );
  return row?.questionId ?? null;
}

export async function getPlanProposal(store: Db, questionId: string): Promise<PlanProposal | null> {
  return store.run((q) => getPlanProposalSteps(q, questionId));
}

export function* recordPlanFiledSteps(
  q: Q,
  questionId: string,
  filed: readonly FiledSubIssue[],
  now: number,
): Steps<PlanProposal> {
  const { planProposal } = q.t;
  yield* q.exec(
    q.orm
      .update(planProposal)
      .set({ filed: filed, filedAt: now })
      .where(and(eq(planProposal.questionId, questionId), isNull(planProposal.filed))),
  );
  const proposal = yield* getPlanProposalSteps(q, questionId);
  if (proposal === null) throw new Error(`Plan proposal ${questionId} is missing`);
  return proposal;
}

export async function recordPlanProjectProgress(
  store: Db,
  questionId: string,
  filed: PlanProjectFiled,
): Promise<void> {
  await store.run((q) =>
    q.exec(
      q.orm
        .update(q.t.planProposal)
        .set({ projectFiled: filed })
        .where(and(eq(q.t.planProposal.questionId, questionId), isNull(q.t.planProposal.filed))),
    ),
  );
}

export function* completePlanTaskSteps(q: Q, itemId: string, now: number) {
  const item = yield* getWorkItemSteps(q, itemId);
  if (!item || item.state !== "awaiting_input" || item.cancelRequested)
    throw new Error("Plan task is no longer waiting for approval");
  if ((yield* getTaskModeSteps(q, itemId)) !== "plan")
    throw new Error("Only plan tasks complete at the plan approval");
  yield* applyWorkItemEventSteps(q, itemId, "answer_completed", { now });
  if (item.currentRunId) yield* markRunSteps(q, item.currentRunId, "ended", now);
  yield* cancelAdvancingJobsSteps(q, itemId, "plan_completed", now);
}
