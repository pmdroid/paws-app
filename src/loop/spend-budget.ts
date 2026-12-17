import { RESTART_REASONS } from "../core";
import {
  getWorkItemSteps,
  itemAgentSpendSteps,
  listLinkAsksSteps,
  applyWorkItemEventSteps,
  type LinkAskSpend,
  type Q,
  type Steps,
} from "../db";
import { askWithLinkSteps } from "./link-ask";

export const DEFAULT_ITEM_SPEND_USD = 60;

const NOT_CARRIED = /^(itemId|runId|handoff|reason|admissionRunnerId|policyReadRetry)$/;

type SpendHold = Omit<LinkAskSpend, "diff">;

export function* spendHoldSteps(
  q: Q,
  itemId: string,
  input: { stepUsd: number | undefined; payload: object },
): Steps<SpendHold | null> {
  const stepUsd = input.stepUsd ?? DEFAULT_ITEM_SPEND_USD;
  if (stepUsd <= 0) return null;
  const asks = yield* listLinkAsksSteps(q, itemId);
  const grantedUsd = Math.max(0, ...asks.map((ask) => ask.spend?.grantedUsd ?? 0));
  const budgetUsd = grantedUsd + stepUsd;
  const { micros, runs } = yield* itemAgentSpendSteps(q, itemId);
  if (micros < Math.round(budgetUsd * 1_000_000)) return null;
  const payload = input.payload as Record<string, unknown>;
  return {
    spentUsd: Math.round(micros / 10_000) / 100,
    runs,
    budgetUsd,
    stepUsd,
    grantedUsd,
    held: {
      reason: RESTART_REASONS.find((reason) => reason === payload.reason) ?? "answer",
      handoff: typeof payload.handoff === "string" ? payload.handoff : "",
      payload: Object.fromEntries(
        Object.entries(payload).filter(([key]) => !NOT_CARRIED.test(key)),
      ),
    },
  };
}

type Hold = { itemId: string; version: number; spend: LinkAskSpend; publicUrl: string | null };

export function* holdAtSpendSteps(q: Q, input: Hold & { now: number }): Steps<boolean> {
  const { itemId, version, ...ask } = input;
  let item = yield* getWorkItemSteps(q, itemId);
  if (!item?.sessionKey || item.version !== version || item.cancelRequested) return false;
  if (item.state === "queued") item = yield* applyWorkItemEventSteps(q, item.id, "dispatched");
  if (item.state !== "running") return false;
  const where = { item, runId: item.currentRunId, head: "", detail: "" };
  yield* askWithLinkSteps(q, { ...where, ...ask, kind: "spend" });
  return true;
}
