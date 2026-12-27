import {
  aggregateAgentCostsSteps,
  aggregateInfraCostsSteps,
  type CostQuery,
  type Db,
  pluginAgentLabel,
  type Q,
} from "../db";

const agentCounts = {
  inputTokens: 0,
  outputTokens: 0,
  thoughtTokens: 0,
  cachedReadTokens: 0,
  cachedWriteTokens: 0,
  totalTokens: 0,
  turns: 0,
  unreported: 0,
};
const counters = Object.keys(agentCounts) as (keyof typeof agentCounts)[];

function emptyTotals() {
  return {
    agent: {
      ...agentCounts,
      costs: [] as {
        currency: string;
        micros: number;
        estimatedMicros: number;
        paidMicros: number;
        includedMicros: number;
        unknownMicros: number;
      }[],
    },
    runner: { micros: 0, seconds: 0 },
    vm: { micros: 0, seconds: 0 },
  };
}

function* aggregate(q: Q, query: CostQuery) {
  const agent = yield* aggregateAgentCostsSteps(q, query);
  const infra = yield* aggregateInfraCostsSteps(q, query);
  const total = emptyTotals();
  const groups = new Map<
    string | null,
    ReturnType<typeof emptyTotals> & { label: string | null }
  >();
  const totalsFor = (row: { total: boolean; key: string | null; label: string | null }) => {
    if (row.total) return total;
    const existing = groups.get(row.key);
    if (existing) {
      existing.label ??= row.label;
      return existing;
    }
    const created = { label: row.key === null ? null : row.label, ...emptyTotals() };
    groups.set(row.key, created);
    return created;
  };
  for (const row of agent) {
    const usage = totalsFor(row).agent;
    for (const counter of counters) usage[counter] += row[counter] ?? 0;
    if (row.currency !== null && row.micros !== null)
      usage.costs.push({
        currency: row.currency,
        micros: row.micros,
        estimatedMicros: row.estimatedMicros,
        paidMicros: row.paidMicros,
        includedMicros: row.includedMicros,
        unknownMicros: row.unknownMicros,
      });
  }
  for (const row of infra) {
    const usage = totalsFor(row)[row.kind === "runner" ? "runner" : "vm"];
    usage.micros = row.micros;
    usage.seconds = row.seconds;
  }
  for (const entry of [total, ...groups.values()])
    entry.agent.costs.sort((a, b) => a.currency.localeCompare(b.currency));
  return {
    total,
    entries: [...groups]
      .sort(([a], [b]) => (a ?? "").localeCompare(b ?? ""))
      .map(([key, totals]) => ({
        key,
        ...totals,
        label:
          query.group === "agent" && key !== null
            ? (pluginAgentLabel(q, key) ?? totals.label)
            : totals.label,
      })),
  };
}

export async function readCosts(db: Db, query: CostQuery, memberId?: string) {
  return db.run(function* (q) {
    const ownQuery =
      memberId === undefined
        ? query
        : { ...query, excludeSystem: true, filters: { ...query.filters, member: memberId } };
    const result = yield* aggregate(q, ownQuery);
    if (memberId === undefined || query.group !== "project") return result;

    const { project } = query.filters;
    const eligible = yield* aggregate(q, {
      ...ownQuery,
      billing: "all",
      itemIds: undefined,
      filters: project === undefined ? { member: memberId } : { project, member: memberId },
    });
    const projects = eligible.entries.flatMap(({ key }) => (key === null ? [] : [key]));
    if (projects.length === 0) return result;
    const shared = yield* aggregate(q, {
      ...query,
      filters: {},
      itemIds: undefined,
      projects,
      excludeSystem: true,
    });
    return {
      total: result.total,
      entries: [
        ...result.entries,
        ...shared.entries.map((entry) => ({ ...entry, scope: "project" as const })),
      ],
    };
  });
}
