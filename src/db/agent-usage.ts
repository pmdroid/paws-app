import { and, desc, eq, sql } from "drizzle-orm";
import { ulid } from "../core";
import type { Q, Steps } from "./db";

const COUNTERS = ["input", "output", "thought", "cachedRead", "cachedWrite", "total"] as const;
type Counter = (typeof COUNTERS)[number];
type Counts = Partial<Record<Counter, number | null>>;

type AgentTurnUsage = {
  runId: string | null;
  generation: number | null;
  commandId: string;
  itemId: string | null;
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

function* previousSteps(q: Q, turn: AgentTurnUsage, sessionId: string) {
  const { agentUsage: u } = q.t;
  const key = JSON.stringify(["agent-usage", turn.workspaceId, turn.agent, sessionId]);
  yield* q.exec(
    q.orm
      .select({ lock: sql`pg_advisory_xact_lock(hashtextextended(${key}, 0))` })
      .from(sql`(SELECT 1) AS lock_scope`),
  );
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
      .where(
        and(
          eq(u.workspaceId, turn.workspaceId),
          eq(u.agent, turn.agent),
          eq(u.sessionId, sessionId),
        ),
      )
      .orderBy(desc(u.receiptOrder))
      .limit(1),
  );
  return row ?? null;
}

export function* recordAgentUsageSteps(q: Q, turn: AgentTurnUsage): Steps<void> {
  const { workItem } = q.t;
  const item =
    turn.itemId === null
      ? null
      : yield* q.one(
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
  const reported: Counts = usage?.tokens ?? {};
  const costMicros = cost ? BigInt(Math.round(cost.amount * 1_000_000)) : null;
  const before = sessionId === null ? null : yield* previousSteps(q, turn, sessionId);
  const prior: Counts = before ?? {};
  const priorCost = before?.cost ?? 0n;
  const restarted =
    (costMicros !== null && costMicros < priorCost) ||
    COUNTERS.some((key) => (reported[key] ?? prior[key] ?? 0) < (prior[key] ?? 0));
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
        costMicros: costMicros === null || restarted ? costMicros : costMicros - priorCost,
        currency: cost?.currency ?? null,
        cumInputTokens: cumulative("input"),
        cumOutputTokens: cumulative("output"),
        cumThoughtTokens: cumulative("thought"),
        cumCachedReadTokens: cumulative("cachedRead"),
        cumCachedWriteTokens: cumulative("cachedWrite"),
        cumTotalTokens: cumulative("total"),
        cumCostMicros: costMicros ?? (restarted ? null : (before?.cost ?? null)),
        reported: usage !== undefined,
        observedAt: turn.observedAt,
      })
      .onConflictDoNothing(),
  );
}
