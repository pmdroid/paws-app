import {
  and,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  notExists,
  or,
  sql,
  type SQLWrapper,
} from "drizzle-orm";
import { agentAccountNameSql, memberNameSql } from "./agent-account-name";
import { evidenceModel, ulid } from "../core";
import { providerUsageSteps } from "./account-provider-usage";
import {
  costConditions,
  costGrouping,
  costItemKey,
  costItemLabel,
  costSum,
  noCostDimension,
  type CostQuery,
} from "./cost-query";
import { afterCommit, type Q, type Steps } from "./db";
import type { RunnerAgentLimit } from "./runners";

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
  identity?: { provider: string; model: string };
  route?: { provider: string; model: string };
  accountId: string | null;
  observedAt: number;
  review?: boolean;
  agentLimits?: RunnerAgentLimit[];
  usage?: {
    tokens?: Partial<Record<(typeof COUNTERS)[number], number>>;
    cost?: { amount: number; currency: string };
    sessionId?: string;
  };
};

function* billingSteps(q: Q, turn: AgentTurnUsage) {
  if (turn.accountId === null) return null;
  const { agentAccount: a } = q.t;
  const account = yield* q.one(
    q.orm
      .select({ auth: a.auth, extraUsage: a.extraUsage })
      .from(a)
      .where(and(eq(a.id, turn.accountId), eq(a.workspaceId, turn.workspaceId))),
  );
  if (!account?.auth) return null;
  if (account.auth === "api_key") return "pay_per_use" as const;
  if (account.extraUsage !== 1) return "included" as const;
  let limits = turn.agentLimits;
  if (!limits?.length) {
    const stored = yield* providerUsageSteps(q, turn.accountId);
    if (stored?.limitsJson) {
      const reading = JSON.parse(stored.limitsJson) as {
        observedAt: number;
        limits: RunnerAgentLimit[];
      };
      if (reading.observedAt <= turn.observedAt) limits = reading.limits;
    }
  }
  return limits?.some((limit) => limit.usedPercent >= 100) ? "extra_usage" : "included";
}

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

export function* recordAgentUsageSteps(
  q: Q,
  increment: (name: string, labels: Record<string, string>, by: number) => void,
  turn: AgentTurnUsage,
): Steps<void> {
  const { workItem } = q.t;
  const item =
    turn.itemId === null
      ? null
      : yield* q.one(
          q.orm
            .select({
              ownerUserId: workItem.ownerUserId,
              linearProjectId: workItem.projectId,
              linearProjectName: workItem.projectName,
            })
            .from(workItem)
            .where(eq(workItem.id, turn.itemId)),
        );
  const model = turn.route?.model ?? evidenceModel(turn.identity, turn.model);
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
  const u = q.t.agentUsage;
  const inserted = yield* q.one(
    q.orm
      .insert(u)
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
        model,
        provider: turn.route?.provider ?? null,
        accountId: turn.accountId,
        billing: yield* billingSteps(q, turn),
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
        review: turn.review ?? false,
        observedAt: turn.observedAt,
      })
      .onConflictDoNothing()
      .returning({
        input: u.inputTokens,
        output: u.outputTokens,
        thought: u.thoughtTokens,
        cached_read: u.cachedReadTokens,
        cached_write: u.cachedWriteTokens,
        costMicros: u.costMicros,
      }),
  );
  if (!inserted) return;
  const { costMicros: costDelta, ...tokens } = inserted;
  const labels = { agent: turn.agent, model: model ?? "unknown" };
  afterCommit(q, () => {
    for (const [kind, value] of Object.entries(tokens))
      if (value !== null && value > 0) increment("agent.tokens", { ...labels, kind }, value);
    if (costDelta !== null && costDelta > 0n)
      increment("agent.cost_micros", labels, Number(costDelta));
  });
}

export function* itemAgentSpendSteps(q: Q, itemId: string) {
  const u = q.t.agentUsage;
  const row = yield* q.one(
    q.orm
      .select({
        micros: sql`coalesce(sum(${u.costMicros}), 0)`.mapWith(Number),
        runs: sql`count(distinct ${u.runId})`.mapWith(Number),
      })
      .from(u)
      .where(and(eq(u.itemId, itemId), sql`${u.review} is not true`)),
  );
  return row ?? { micros: 0, runs: 0 };
}

export function* itemAgentTurnsSteps(q: Q, itemId: string): Steps<number> {
  const { agentUsage: u, runnerCommand: c } = q.t;
  const other = q.orm
    .select({ id: c.id })
    .from(c)
    .where(and(eq(c.id, u.commandId), ne(c.kind, "run")));
  const row = yield* q.one(
    q.orm
      .select({ turns: sql`count(distinct ${u.commandId})`.mapWith(Number) })
      .from(u)
      .where(
        and(
          eq(u.itemId, itemId),
          sql`${u.review} is not true`,
          isNotNull(u.generation),
          notExists(other),
        ),
      ),
  );
  return row?.turns ?? 0;
}

export type ItemAgentUsageRow = {
  id: string;
  itemId: string;
  workspaceId: string;
  commandId: string;
  observedAt: number;
  costMicros: number | null;
  currency: string | null;
  estimateMicros: number | null;
  estimable: boolean;
  turn: boolean;
};

export function* listItemAgentUsageSteps(
  q: Q,
  itemIds: readonly string[],
): Steps<ItemAgentUsageRow[]> {
  if (itemIds.length === 0) return [];
  const { agentUsage: u, modelsDevPrice: maker, inferenceModel: offer, runnerCommand: c } = q.t;
  const { canEstimate, estimate, makerPrice, offerPrice } = agentEstimate(q);
  const other = q.orm
    .select({ id: c.id })
    .from(c)
    .where(and(eq(c.id, u.commandId), ne(c.kind, "run")));
  return yield* q.all(
    q.orm
      .select({
        id: u.id,
        itemId: sql<string>`${u.itemId}`,
        workspaceId: u.workspaceId,
        commandId: u.commandId,
        observedAt: u.observedAt,
        costMicros: sql<number | null>`${u.costMicros}`.mapWith((value) =>
          value === null ? null : Number(value),
        ),
        currency: u.currency,
        estimateMicros: sql<number | null>`round(${estimate})`.mapWith((value) =>
          value === null ? null : Number(value),
        ),
        estimable: sql`${canEstimate}`.mapWith(Boolean),
        turn: sql`(${u.generation} is not null and ${u.review} is not true and not exists (${other}))`.mapWith(
          Boolean,
        ),
      })
      .from(u)
      .leftJoin(maker, makerPrice)
      .leftJoin(offer, offerPrice)
      .where(inArray(u.itemId, [...itemIds]))
      .orderBy(u.observedAt, u.id),
  );
}

/* Invariant: Work through a provider takes that provider's price and all other work its maker's, so
 * the two joins never both find a row.
 */
function agentEstimate({ t: { agentUsage: u, modelsDevPrice: maker, inferenceModel: offer } }: Q) {
  const price = (
    column: "inputMicros" | "cachedReadMicros" | "cachedWriteMicros" | "outputMicros",
  ) => sql`coalesce(${maker[column]}, ${offer[column]})`;
  const input = price("inputMicros");
  const canEstimate = sql`${u.costMicros} is null and ${input} is not null
    and num_nonnulls(${u.inputTokens}, ${u.cachedReadTokens}, ${u.cachedWriteTokens}, ${u.outputTokens}) > 0`;
  const estimate = sql`case when ${canEstimate} then (
      coalesce(${u.inputTokens}, 0)::numeric * ${input}
      + coalesce(${u.cachedReadTokens}, 0)::numeric * coalesce(${price("cachedReadMicros")}, ${input})
      + coalesce(${u.cachedWriteTokens}, 0)::numeric * coalesce(${price("cachedWriteMicros")}, ${input})
      + coalesce(${u.outputTokens}, 0)::numeric * ${price("outputMicros")}
    ) / 1000000 end`;
  return {
    canEstimate,
    estimate,
    makerPrice: and(isNull(u.provider), eq(maker.agent, u.agent), eq(maker.model, u.model)),
    offerPrice: and(eq(offer.provider, u.provider), eq(offer.model, u.model)),
  };
}

export function* aggregateAgentCostsSteps(q: Q, query: CostQuery) {
  const {
    agentUsage: u,
    modelsDevPrice: maker,
    inferenceModel: offer,
    runnerExecutionUsage: execution,
    runner,
    workItem,
    workspaceUser,
    agentAccount,
  } = q.t;
  const systemKey = (key: SQLWrapper) =>
    sql`case when ${u.itemId} is null then 'system' else ${key} end`;
  const dimensions = {
    day: sql`to_char(to_timestamp(${u.observedAt} / 1000.0) at time zone 'UTC', 'YYYY-MM-DD')`,
    member: systemKey(u.ownerUserId),
    project: systemKey(u.linearProjectId),
    repository: u.repository,
    account: u.accountId,
    agent: u.agent,
    model: u.model,
    runner: runner.id,
    item: sql`coalesce(${u.itemId}, 'system')`,
    kind: sql`'agent'::text`,
  };
  const key =
    query.group === "item"
      ? systemKey(costItemKey(workItem.linearIdentifier, u.itemId))
      : dimensions[query.group];
  const labels: Partial<Record<CostQuery["group"], SQLWrapper>> = {
    member: memberNameSql(workspaceUser),
    project: u.linearProjectName,
    account: agentAccountNameSql(q),
    runner: runner.name,
    item: query.group === "item" ? costItemLabel(q) : noCostDimension,
  };
  const label = labels[query.group] ?? noCostDimension;
  const { canEstimate, estimate, makerPrice, offerPrice } = agentEstimate(q);
  const amount = sql`coalesce(${u.costMicros}, ${estimate})`;
  const paid = inArray(u.billing, ["extra_usage", "pay_per_use"]);
  const micros = sql`round(sum(${amount}))`;
  const paidMicros = sql`coalesce(round(sum(${amount}) filter (where ${paid})), 0)`;
  /* Why: Round cumulative amounts so the split reconciles to the total and paid stays the same in
   * both modes.
   */
  const knownMicros = sql`coalesce(round(sum(${amount}) filter (where ${or(paid, eq(u.billing, "included"))})), 0)`;
  const currency = sql<string | null>`case when ${canEstimate} then 'USD' else ${u.currency} end`;
  const grouping = costGrouping(
    key,
    currency,
    query.group === "member" || query.group === "project" || query.group === "item"
      ? sql`case when ${u.itemId} is null then 'System' else ${label} end`
      : label,
  );
  return yield* q.all(
    q.orm
      .select({
        ...grouping.selection,
        currency,
        micros: micros.mapWith(Number),
        estimatedMicros: sql`coalesce(round(sum(${estimate})), 0)`.mapWith(Number),
        paidMicros: paidMicros.mapWith(Number),
        includedMicros: sql`${knownMicros} - ${paidMicros}`.mapWith(Number),
        unknownMicros: sql`coalesce(${micros}, 0) - ${knownMicros}`.mapWith(Number),
        inputTokens: costSum(u.inputTokens),
        outputTokens: costSum(u.outputTokens),
        thoughtTokens: costSum(u.thoughtTokens),
        cachedReadTokens: costSum(u.cachedReadTokens),
        cachedWriteTokens: costSum(u.cachedWriteTokens),
        totalTokens: costSum(u.totalTokens),
        turns: sql`count(*)`.mapWith(Number),
        unreported:
          sql`count(*) filter (where ${u.costMicros} is null and not (${canEstimate}))`.mapWith(
            Number,
          ),
      })
      .from(u)
      .leftJoin(maker, makerPrice)
      .leftJoin(offer, offerPrice)
      .leftJoin(workItem, eq(workItem.id, u.itemId))
      .leftJoin(workspaceUser, eq(workspaceUser.id, u.ownerUserId))
      .leftJoin(
        agentAccount,
        and(eq(agentAccount.id, u.accountId), eq(agentAccount.workspaceId, u.workspaceId)),
      )
      .leftJoin(execution, eq(execution.commandId, u.commandId))
      .leftJoin(
        runner,
        and(eq(runner.id, execution.runnerId), eq(runner.workspaceId, u.workspaceId)),
      )
      .where(
        and(
          eq(u.workspaceId, query.workspaceId),
          gte(u.observedAt, Date.parse(query.from)),
          lt(u.observedAt, Date.parse(query.to) + 86_400_000),
          query.excludeSystem ? isNotNull(u.itemId) : undefined,
          query.billing === "paid" ? paid : undefined,
          ...costConditions(query, dimensions),
        ),
      )
      .groupBy(grouping.sets),
  );
}
