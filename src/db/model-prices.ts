import { and, eq, getTableColumns, isNotNull } from "drizzle-orm";
import type { Q } from "./db";
import type { modelPrice } from "./schema-pg/model-prices";

export function* listModelPricesSteps(q: Q, workspaceId: string) {
  const { modelPrice: price, agentUsage: usage } = q.t;
  const { workspaceId: workspace, ...fields } = getTableColumns(price);
  const prices = yield* q.all(
    q.orm
      .select(fields)
      .from(price)
      .where(eq(workspace, workspaceId))
      .orderBy(price.agent, price.model),
  );
  const seenModels = yield* q.all(
    q.orm
      .selectDistinct({ agent: usage.agent, model: usage.model })
      .from(usage)
      .where(and(eq(usage.workspaceId, workspaceId), isNotNull(usage.model)))
      .orderBy(usage.agent, usage.model),
  );
  const providers = q.agentProviders?.();
  return {
    prices,
    seenModels: providers
      ? seenModels.map((row) => ({ ...row, agentLabel: providers.get(row.agent) }))
      : seenModels,
  };
}

export function* setModelPriceSteps(q: Q, price: typeof modelPrice.$inferSelect) {
  const table = q.t.modelPrice;
  const { workspaceId, agent, model, ...rates } = price;
  yield* q.exec(
    q.orm
      .insert(table)
      .values({ workspaceId, agent, model, ...rates })
      .onConflictDoUpdate({ target: [table.workspaceId, table.agent, table.model], set: rates }),
  );
}
