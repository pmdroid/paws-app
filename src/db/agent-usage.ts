import { and, desc, eq } from "drizzle-orm";
import { ulid } from "../core";
import type { Q, Steps } from "./db";

const COUNTERS = ["input", "output", "thought", "cachedRead", "cachedWrite", "total"] as const;
type Counter = (typeof COUNTERS)[number] | "cost";
type Counts = Partial<Record<Counter, number | null>>;

export type AgentTurnUsage = {
  runId: string;
  generation: number;
  commandId: string;
  itemId: string;
  workspaceId: string;
  repository: string | null;
  agent: string;
  model: string | null;
  accountId: string | null;
  observedAt: number;
  usage?: {
    tokens?: Partial<Record<(typeof COUNTERS)[number], number>>;
    cost?: { amount: number; currency: string };
    sessionId?: string;
  };
};

function* previousSteps(q: Q, agent: string, sessionId: string) {
  const { agentUsage: u } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        input: u.cumInputTokens,
        output: u.cumOutputTokens,
        thought: u.cumThoughtTokens,
        cachedRead: u.cumCachedReadTokens,
        cachedWrite: u.cumCachedWriteTokens,
        total: u.cumTotalTokens,
        cost: u.cumCostMicros,
      })
      .from(u)
      .where(and(eq(u.agent, agent), eq(u.sessionId, sessionId)))
      .orderBy(desc(u.observedAt), desc(u.id))
      .limit(1),
  );
  return row ?? null;
}

export function* recordAgentUsageSteps(q: Q, turn: AgentTurnUsage): Steps<void> {
  const { workItem } = q.t;
  const item = yield* q.one(
    q.orm
      .select({
        ownerUserId: workItem.ownerUserId,
        linearProjectId: workItem.linearProjectId,
        linearProjectName: workItem.linearProjectName,
      })
      .from(workItem)
      .where(eq(workItem.id, turn.itemId)),
  );
  const usage = turn.usage;
  const sessionId = usage?.sessionId ?? null;
  const cost = usage?.cost;
  const reported: Counts = {
    ...usage?.tokens,
    ...(cost ? { cost: Math.round(cost.amount * 1_000_000) } : {}),
  };
  const before = sessionId === null ? null : yield* previousSteps(q, turn.agent, sessionId);
  const prior: Counts = before ?? {};
  const restarted = (Object.keys(reported) as Counter[]).some(
    (key) => (reported[key] ?? 0) < (prior[key] ?? 0),
  );
  const cumulative = (key: Counter) => reported[key] ?? (restarted ? null : (prior[key] ?? null));
  const delta = (key: Counter) => {
    const value = reported[key];
    if (value === undefined || value === null) return null;
    return restarted ? value : value - (prior[key] ?? 0);
  };
  yield* q.exec(
    q.orm
      .insert(q.t.agentUsage)
      .values({
        id: ulid(turn.observedAt),
        runId: turn.runId,
        generation: turn.generation,
        commandId: turn.commandId,
        itemId: turn.itemId,
        workspaceId: turn.workspaceId,
        ownerUserId: item?.ownerUserId ?? null,
        linearProjectId: item?.linearProjectId ?? null,
        linearProjectName: item?.linearProjectName ?? null,
        repository: turn.repository,
        agent: turn.agent,
        model: turn.model,
        accountId: turn.accountId,
        sessionId,
        inputTokens: delta("input"),
        outputTokens: delta("output"),
        thoughtTokens: delta("thought"),
        cachedReadTokens: delta("cachedRead"),
        cachedWriteTokens: delta("cachedWrite"),
        totalTokens: delta("total"),
        costMicros: delta("cost"),
        currency: cost?.currency ?? null,
        cumInputTokens: cumulative("input"),
        cumOutputTokens: cumulative("output"),
        cumThoughtTokens: cumulative("thought"),
        cumCachedReadTokens: cumulative("cachedRead"),
        cumCachedWriteTokens: cumulative("cachedWrite"),
        cumTotalTokens: cumulative("total"),
        cumCostMicros: cumulative("cost"),
        reported: usage !== undefined,
        observedAt: turn.observedAt,
      })
      .onConflictDoNothing(),
  );
}
