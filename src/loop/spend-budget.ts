import {
  applyWorkItemEventSteps,
  emitJobReady,
  getWorkItemSteps,
  itemAgentSpendSteps,
  listLinkAsksSteps,
  type Db,
  type LinkAskRounds,
  type WorkItemRecord,
} from "../db";
import { spendBudgetDetail } from "../questions";
import { askWithLinkSteps, linkAskAvailable } from "./link-ask";
import { askSteps } from "./operations";

export const DEFAULT_ITEM_SPEND_USD = 60;

type Spend = NonNullable<LinkAskRounds["spend"]>;

export async function spendOverBudget(
  store: Db,
  itemId: string,
  limitUsd: number | undefined | (() => Promise<number | undefined>),
): Promise<Spend | null> {
  const { spend, asks } = await store.run(function* (q) {
    return {
      spend: yield* itemAgentSpendSteps(q, itemId),
      asks: (yield* listLinkAsksSteps(q, itemId)).filter((ask) => ask.rounds?.spend),
    };
  });
  if (spend.micros <= 0) return null;
  const latest = asks.at(-1);
  if (
    latest?.decision === "split" &&
    (spend.lastAt === null || spend.lastAt <= (latest.decidedAt ?? 0))
  )
    return null;
  const baseUsd =
    (typeof limitUsd === "function" ? await limitUsd() : limitUsd) ?? DEFAULT_ITEM_SPEND_USD;
  if (baseUsd <= 0) return null;
  const budget = asks
    .filter((ask) => ask.decision === "continue")
    .reduce(
      (sum, ask) => sum + Math.round(ask.rounds!.spend!.stepUsd * 1e6),
      Math.round(baseUsd * 1e6),
    );
  if (spend.micros < budget) return null;
  return { micros: spend.micros, runs: spend.runs, budgetUsd: budget / 1e6, stepUsd: baseUsd };
}

export async function askSpendBudget(
  store: Db,
  input: {
    item: WorkItemRecord;
    spend: Spend;
    head: string;
    diff: { lines: number; files: number } | null;
    handoff: string;
    split: number;
    publicUrl: string | null;
    now: number;
  },
): Promise<boolean> {
  if (input.item.sessionKey === null) return false;
  const asked = await store.transaction(function* (q) {
    const item = yield* getWorkItemSteps(q, input.item.id);
    if (item === null || item.state === "cancelled" || item.cancelRequested) return false;
    const current =
      item.state === "queued" ? yield* applyWorkItemEventSteps(q, item.id, "dispatched") : item;
    if (!linkAskAvailable(input.publicUrl)) {
      yield* askSteps(
        q,
        { itemId: item.id, runId: item.currentRunId, sessionId: input.item.sessionKey! },
        "agent",
        `This item reached its agent spend budget. ${spendBudgetDetail(input.spend, input.diff)} Keep going and Split need a dashboard link: set PAWS_PUBLIC_URL, or raise limits.item_spend_usd in .agents/paws.yaml and reply here. Stop the item to end it.`,
        { reason: "spend_budget", now: input.now },
      );
      return true;
    }
    yield* askWithLinkSteps(q, {
      item: current,
      runId: item.currentRunId,
      kind: "rounds",
      head: input.head,
      title: "This item reached its agent spend budget.",
      detail: spendBudgetDetail(input.spend, input.diff),
      rounds: {
        rounds: [],
        open: [],
        bugClass: null,
        limit: null,
        handoff: input.handoff,
        ...(input.split > 0 ? { split: input.split } : {}),
        spend: input.spend,
      },
      publicUrl: input.publicUrl,
      now: input.now,
    });
    return true;
  });
  if (asked) emitJobReady(store);
  return asked;
}
