import { and, count, desc, eq, gte, inArray, isNotNull, isNull, lt, notInArray } from "drizzle-orm";
import { enqueueAlertSteps } from "./alert-destinations";
import type { Q } from "./db";
import { costBudget, costBudgetLevel } from "./schema-pg";

export function* costBudgetSteps(q: Q, workspaceId: string) {
  const row = yield* q.one(
    q.orm
      .select({ monthlyMicros: costBudget.monthlyMicros })
      .from(costBudget)
      .where(eq(costBudget.workspaceId, workspaceId)),
  );
  return row?.monthlyMicros ?? null;
}

export function* saveCostBudgetSteps(
  q: Q,
  input: {
    workspaceId: string;
    monthlyMicros: number | null;
    updatedBy: string | null;
    now: number;
  },
) {
  const set = {
    monthlyMicros: input.monthlyMicros,
    updatedBy: input.updatedBy,
    updatedAt: input.now,
  };
  yield* q.exec(
    q.orm
      .insert(costBudget)
      .values({ workspaceId: input.workspaceId, ...set })
      .onConflictDoUpdate({ target: costBudget.workspaceId, set }),
  );
}

export function* costBudgetsSteps(q: Q) {
  const rows = yield* q.all(
    q.orm
      .select({
        workspaceId: costBudget.workspaceId,
        monthlyMicros: costBudget.monthlyMicros,
        updatedAt: costBudget.updatedAt,
      })
      .from(costBudget)
      .where(isNotNull(costBudget.monthlyMicros)),
  );
  return rows.map((row) => ({ ...row, monthlyMicros: row.monthlyMicros! }));
}

/* Why: The infra ledger prices a day after it ends, so the last day of a month lands early on the
 * next one. Checking the previous month for two days keeps that spend from missing its level.
 * A budget set after that month ended doesn't apply to it.
 */
const LATE_LEDGER_MS = 2 * 86_400_000;
const utcMonth = (at: number) => new Date(at).toISOString().slice(0, 7);
export const costBudgetMonths = (now: number, budgetSetAt = 0) =>
  [...new Set([utcMonth(now - LATE_LEDGER_MS), utcMonth(now)])].filter(
    (month) => month >= utcMonth(budgetSetAt),
  );

export function* unclassifiedAgentTurnsSteps(q: Q, workspaceId: string, from: number, to: number) {
  const u = q.t.agentUsage;
  const row = yield* q.one(
    q.orm
      .select({ count: count() })
      .from(u)
      .where(
        and(
          eq(u.workspaceId, workspaceId),
          gte(u.observedAt, from),
          lt(u.observedAt, to),
          isNull(u.billing),
        ),
      ),
  );
  return row?.count ?? 0;
}

export function* recordCostBudgetLevelsSteps(
  q: Q,
  input: {
    workspaceId: string;
    monthlyMicros: number;
    month: string;
    reached: number[];
    detail: string;
    now: number;
  },
) {
  const { workspaceId, month, reached, detail } = input;
  // Invariant: A budget changed while the costs were added up must not spend a level this month.
  const current = yield* q.one(
    q.orm
      .select({ monthlyMicros: costBudget.monthlyMicros })
      .from(costBudget)
      .where(eq(costBudget.workspaceId, workspaceId))
      .for("update"),
  );
  if (current?.monthlyMicros !== input.monthlyMicros) return [];
  const scope = and(eq(costBudgetLevel.workspaceId, workspaceId), eq(costBudgetLevel.month, month));
  yield* q.exec(
    q.orm
      .update(costBudgetLevel)
      .set({ reached: false })
      .where(and(scope, notInArray(costBudgetLevel.level, [...reached, -1]))),
  );
  if (reached.length === 0) return [];
  yield* q.exec(
    q.orm
      .update(costBudgetLevel)
      .set({ reached: true, detail })
      .where(and(scope, inArray(costBudgetLevel.level, reached))),
  );
  const raised = yield* q.all(
    q.orm
      .insert(costBudgetLevel)
      .values(
        reached.map((level) => ({
          workspaceId,
          month,
          level,
          detail,
          reached: true,
          raisedAt: input.now,
        })),
      )
      .onConflictDoNothing()
      .returning({ level: costBudgetLevel.level }),
  );
  const levels = raised.map((row) => row.level);
  // Why: One check can pass several levels at once, and the highest one says it all.
  const level = Math.max(...levels);
  if (levels.length > 0)
    yield* enqueueAlertSteps(
      q,
      `cost_budget:${month}:${level}`,
      { workspaceId, title: costBudgetTitle(month, level), text: detail, page: "/costs" },
      input.now,
    );
  return levels;
}

export const costBudgetTitle = (month: string, level: number) =>
  `${level}% of the ${month} budget is used`;

export function* reachedCostBudgetLevelsSteps(q: Q, workspaceId: string, now: number) {
  return yield* q.all(
    q.orm
      .selectDistinctOn([costBudgetLevel.month], {
        month: costBudgetLevel.month,
        level: costBudgetLevel.level,
        raisedAt: costBudgetLevel.raisedAt,
        detail: costBudgetLevel.detail,
      })
      .from(costBudgetLevel)
      .innerJoin(costBudget, eq(costBudget.workspaceId, costBudgetLevel.workspaceId))
      .where(
        and(
          eq(costBudgetLevel.workspaceId, workspaceId),
          inArray(costBudgetLevel.month, costBudgetMonths(now)),
          eq(costBudgetLevel.reached, true),
          isNotNull(costBudget.monthlyMicros),
        ),
      )
      .orderBy(costBudgetLevel.month, desc(costBudgetLevel.level)),
  );
}
