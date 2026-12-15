import {
  applyWorkItemEventSteps,
  approvedSpendCeilingSteps,
  emitJobReady,
  getLinkAskSteps,
  getWorkItemSteps,
  itemAgentSpendSteps,
  type Db,
  type LinkAskSpend,
  type Q,
  type Steps,
} from "../db";
import { dollars } from "../questions";
import { askWithLinkSteps } from "./link-ask";
import type { CandidateSize } from "./narrow-back";

export const DEFAULT_ITEM_SPEND_USD = 60;
const SPLIT_JOB = "resume:link-ask:";

export function spendBudgetMicros(usd: number | undefined): number {
  const amount = usd ?? DEFAULT_ITEM_SPEND_USD;
  return amount > 0 ? Math.max(Math.round(amount * 1_000_000), 1) : 0;
}

function* overBudgetSteps(q: Q, itemId: string, budgetMicros: number) {
  const spent = yield* itemAgentSpendSteps(q, itemId);
  const limit = Math.max(budgetMicros, yield* approvedSpendCeilingSteps(q, itemId));
  return spent.micros >= limit ? { ...spent, limit } : null;
}

export async function itemOverSpendBudget(
  store: Db,
  itemId: string,
  budgetMicros: number,
): Promise<boolean> {
  if (budgetMicros <= 0) return false;
  return (await store.run((q) => overBudgetSteps(q, itemId, budgetMicros))) !== null;
}

export async function holdForSpend(
  store: Db,
  input: {
    itemId: string;
    budgetMicros: number;
    split: number;
    size: CandidateSize | undefined;
    held: LinkAskSpend["held"];
    publicUrl: string | null;
    now: number;
  },
): Promise<boolean> {
  const held = await store.transaction(function* (q): Steps<boolean> {
    let item = yield* getWorkItemSteps(q, input.itemId);
    if (!item?.sessionKey || item.cancelRequested) return false;
    if (item.state !== "queued" && item.state !== "running") return false;
    const spent = yield* overBudgetSteps(q, item.id, input.budgetMicros);
    if (spent === null) return false;
    const split = input.held.jobKey?.startsWith(SPLIT_JOB)
      ? yield* getLinkAskSteps(q, input.held.jobKey.slice(SPLIT_JOB.length))
      : null;
    if (
      split?.itemId === item.id &&
      split.kind === "spend" &&
      split.decision === "split" &&
      !split.spend?.splitTaken
    )
      return false;
    if (item.state === "queued") item = yield* applyWorkItemEventSteps(q, item.id, "dispatched");
    const size = input.size
      ? ` The latest Closeout diff is ${input.size.lines.toLocaleString("en-US")} ${input.size.lines === 1 ? "line" : "lines"} in ${input.size.files} ${input.size.files === 1 ? "file" : "files"}.`
      : "";
    const unknown = spent.unknownMicros
      ? ` It includes ${dollars(spent.unknownMicros)} recorded before Paws marked Closeout review spend, which may be review spend.`
      : "";
    yield* askWithLinkSteps(q, {
      item,
      runId: item.currentRunId,
      kind: "spend",
      head: item.checkpoint?.wipCommit ?? "",
      title: `${item.linearIdentifier} reached its ${dollars(spent.limit)} agent spend budget.`,
      detail: `Agent spend so far is ${dollars(spent.micros)} across ${spent.runs} ${spent.runs === 1 ? "run" : "runs"}.${unknown}${size} Paws starts no new agent turn until you keep going, split the issue or stop.`,
      spend: {
        grantMicros: input.budgetMicros,
        ceilingMicros: spent.limit + input.budgetMicros,
        ...(input.split > 0 ? { split: input.split } : {}),
        held: input.held,
      },
      publicUrl: input.publicUrl,
      now: input.now,
    });
    return true;
  });
  if (held) emitJobReady(store);
  return held;
}
