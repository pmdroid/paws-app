import { JOB_KIND, RESTART_REASONS } from "../core";
import {
  consumeSpendSplitSteps,
  enqueueJobSteps,
  getLinkAskSteps,
  getWorkItemSteps,
  itemAgentSpendSteps,
  itemAgentTurnsSteps,
  latestRestartEventSteps,
  listLinkAsksSteps,
  publicationHeldWorkSteps,
  readSettingSectionsSteps,
  runnerHoldsRunWorkSteps,
  type LinkAskSpend,
  type Q,
  type Steps,
  type WorkItemRecord,
} from "../db";
import { effectiveItemLimits, storedExperimental } from "../config";
import { askWithLinkSteps } from "./link-ask";
import { awaitQuestionSteps } from "./operations";

const NOT_CARRIED = /^(itemId|runId|handoff|reason|admissionRunnerId|policyReadRetry|spendSplit)$/;

export type SpendHold = Omit<LinkAskSpend, "diff">;

export class SpendSplitSpent extends Error {
  constructor(readonly hold: SpendHold) {
    super("The split turn already started past the agent spend budget.");
  }
}

export function spendSplitIn(error: unknown): SpendSplitSpent | null {
  const cause = error instanceof SpendSplitSpent ? error : (error as Error | undefined)?.cause;
  return cause instanceof SpendSplitSpent ? cause : null;
}

export function* dispatchSpendSplitSteps(
  q: Q,
  itemId: string,
  payload: Record<string, unknown>,
  now: number,
): Steps<void> {
  const split = payload.spendSplit;
  if (typeof split !== "string" || (yield* consumeSpendSplitSteps(q, split, now))) return;
  const spend = (yield* getLinkAskSteps(q, split))?.spend;
  const step = { stepUsd: spend?.stepUsd ?? 0, stepTurns: spend?.turns?.step ?? 0, payload };
  const hold = yield* spendHoldSteps(q, itemId, step);
  if (hold) throw new SpendSplitSpent(hold);
}

export function* turnPendingSteps(q: Q, item: WorkItemRecord, now: number): Steps<boolean> {
  const runId = item.currentRunId;
  if (!runId || (yield* runnerHoldsRunWorkSteps(q, runId, now))) return !!runId;
  return (yield* publicationHeldWorkSteps(q, runId, now)) !== null;
}

export function* underLimitsSteps(q: Q, itemId: string, spend: LinkAskSpend): Steps<boolean> {
  if (!spend.repositoryLimits) return false;
  const settings = yield* readSettingSectionsSteps(q, LIMIT_SECTIONS);
  const { itemSpendBudget, agentTurnLimit } = storedExperimental(settings);
  const limits = effectiveItemLimits(settings, spend.repositoryLimits);
  const stepUsd = itemSpendBudget ? limits.spendUsd : 0;
  const stepTurns = agentTurnLimit ? limits.turns : 0;
  return (yield* spendHoldSteps(q, itemId, { stepUsd, stepTurns, payload: {} })) === null;
}

export function* spendHoldSteps(
  q: Q,
  itemId: string,
  input: { stepUsd: number | undefined; stepTurns?: number; payload: object },
): Steps<SpendHold | null> {
  const stepUsd = input.stepUsd ?? 60;
  const step = input.stepTurns ?? 15;
  if (stepUsd <= 0 && step <= 0) return null;
  const asks = (yield* listLinkAsksSteps(q, itemId)).map((ask) => ask.spend);
  const grantedUsd = Math.max(0, ...asks.map((spend) => spend?.grantedUsd ?? 0));
  const granted = Math.max(0, ...asks.map((spend) => spend?.turns?.granted ?? 0));
  const budgetUsd = grantedUsd + stepUsd;
  const { micros, runs } = yield* itemAgentSpendSteps(q, itemId);
  const count = step > 0 ? yield* itemAgentTurnsSteps(q, itemId) : 0;
  const overSpend = stepUsd > 0 && micros >= Math.round(budgetUsd * 1_000_000);
  const overTurns = step > 0 && count >= granted + step;
  if (!overSpend && !overTurns) return null;
  const payload = input.payload as Record<string, unknown>;
  const reason = (value: unknown) => RESTART_REASONS.find((known) => known === value);
  const restarted = reason((yield* latestRestartEventSteps(q, itemId))?.reason);
  return {
    ...{ spentUsd: Math.round(micros / 10_000) / 100, runs, budgetUsd, stepUsd, grantedUsd },
    ...(overSpend ? {} : { underBudget: true }),
    ...(overTurns ? { turns: { count, limit: granted + step, step, granted } } : {}),
    held: {
      reason: reason(payload.reason) ?? restarted ?? "answer",
      handoff: typeof payload.handoff === "string" ? payload.handoff : "",
      payload: {
        ...Object.fromEntries(Object.entries(payload).filter(([key]) => !NOT_CARRIED.test(key))),
        fixRounds: 0,
      },
    },
  };
}

type Hold = { itemId: string; version: number; spend: LinkAskSpend; publicUrl: string | null };
type Held = Hold & { now: number };
const LIMIT_SECTIONS = ["experimental", "item_limits"];

export function* holdAtSpendSteps(q: Q, input: Held): Steps<boolean> {
  const { itemId, version, ...ask } = input;
  const item = yield* getWorkItemSteps(q, itemId);
  if (!item?.sessionKey || item.version !== version || item.cancelRequested) return false;
  if (!["queued", "running", "recovering"].includes(item.state)) return false;
  const where = { item, runId: item.currentRunId, head: "", detail: "" };
  const { question } = yield* askWithLinkSteps(q, { ...where, ...ask, kind: "spend" });
  if (item.state === "queued") yield* awaitQuestionSteps(q, item, question, input.now);
  if (yield* underLimitsSteps(q, itemId, input.spend))
    yield* enqueueJobSteps(q, { queue: JOB_KIND.itemLimitsSaved, now: input.now });
  return true;
}
