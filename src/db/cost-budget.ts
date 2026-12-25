import { and, desc, eq, inArray, isNotNull, notInArray } from "drizzle-orm";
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
      .select({ workspaceId: costBudget.workspaceId, monthlyMicros: costBudget.monthlyMicros })
      .from(costBudget)
      .where(isNotNull(costBudget.monthlyMicros)),
  );
  return rows.map((row) => ({ workspaceId: row.workspaceId, monthlyMicros: row.monthlyMicros! }));
}

export function* recordCostBudgetLevelsSteps(
  q: Q,
  input: { workspaceId: string; month: string; reached: number[]; detail: string; now: number },
) {
  const { workspaceId, month, reached, detail } = input;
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
  return raised.map((row) => row.level);
}

export function* reachedCostBudgetLevelSteps(q: Q, workspaceId: string, month: string) {
  return yield* q.one(
    q.orm
      .select({
        level: costBudgetLevel.level,
        raisedAt: costBudgetLevel.raisedAt,
        detail: costBudgetLevel.detail,
      })
      .from(costBudgetLevel)
      .innerJoin(costBudget, eq(costBudget.workspaceId, costBudgetLevel.workspaceId))
      .where(
        and(
          eq(costBudgetLevel.workspaceId, workspaceId),
          eq(costBudgetLevel.month, month),
          eq(costBudgetLevel.reached, true),
          isNotNull(costBudget.monthlyMicros),
        ),
      )
      .orderBy(desc(costBudgetLevel.level))
      .limit(1),
  );
}
