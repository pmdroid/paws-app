import {
  applyWorkItemEventSteps,
  approvedSpendCeilingSteps,
  emitJobReady,
  getWorkItemSteps,
  itemAgentSpendSteps,
  latestRestartEventSteps,
  openFixRecordsSteps,
  type Db,
  type LinkAskSpend,
  type Q,
  type Steps,
} from "../db";
import { dollars } from "../questions";
import { askWithLinkSteps } from "./link-ask";
import type { CandidateSize } from "./narrow-back";

export const spendBudgetMicros = (usd = 60) => (usd > 0 ? Math.max(Math.round(usd * 1e6), 1) : 0);

function* overBudgetSteps(q: Q, itemId: string, budgetMicros: number) {
  const spent = yield* itemAgentSpendSteps(q, itemId);
  const limit = Math.max(budgetMicros, yield* approvedSpendCeilingSteps(q, itemId));
  return budgetMicros > 0 && spent.micros >= limit ? { ...spent, limit } : null;
}

export async function holdForSpend(
  store: Db,
  input: {
    itemId: string;
    version: number;
    budgetMicros: number;
    size: () => Promise<CandidateSize | undefined>;
    held: LinkAskSpend["held"];
    publicUrl: string | null;
    now: number;
  },
): Promise<boolean> {
  if (!(await store.run((q) => overBudgetSteps(q, input.itemId, input.budgetMicros)))) return false;
  const lines = await input.size();
  const size = lines
    ? ` The latest Closeout diff is ${lines.lines.toLocaleString("en-US")} ${lines.lines === 1 ? "line" : "lines"} in ${lines.files} ${lines.files === 1 ? "file" : "files"}.`
    : "";
  const held = await store.transaction(function* (q): Steps<boolean> {
    let item = yield* getWorkItemSteps(q, input.itemId);
    if (!item?.sessionKey || item.cancelRequested || item.version !== input.version) return false;
    if (item.state !== "queued" && item.state !== "running") return false;
    const spent = yield* overBudgetSteps(q, item.id, input.budgetMicros);
    if (spent === null) return false;
    if (item.state === "queued") item = yield* applyWorkItemEventSteps(q, item.id, "dispatched");
    yield* askWithLinkSteps(q, {
      item,
      runId: item.currentRunId,
      kind: "spend",
      head: item.checkpoint?.wipCommit ?? "",
      title: `${item.linearIdentifier} reached its ${dollars(spent.limit)} agent spend budget.`,
      detail: `Agent spend so far is ${dollars(spent.micros)} across ${spent.runs} ${spent.runs === 1 ? "run" : "runs"}.${size} Paws starts no new agent turn until you keep going (+${dollars(input.budgetMicros)}) or stop.`,
      spend: {
        grantMicros: input.budgetMicros,
        ceilingMicros: Math.max(spent.limit, spent.micros) + input.budgetMicros,
        held: {
          ...input.held,
          reason: (yield* latestRestartEventSteps(q, item.id))?.reason,
          fixRecords: (yield* openFixRecordsSteps(q, item.id)).map(({ id }) => id),
        },
      },
      publicUrl: input.publicUrl,
      now: input.now,
    });
    return true;
  });
  if (held) emitJobReady(store);
  return held;
}
