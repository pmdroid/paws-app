import { isNotNull } from "drizzle-orm";
import type { Q } from "./db";

export type ModelsDevPriceRow = {
  agent: string;
  model: string;
  inputMicros: number;
  cachedReadMicros: number;
  cachedWriteMicros: number | null;
  outputMicros: number;
};

export function* seenAgentModelsSteps(q: Q) {
  const u = q.t.agentUsage;
  const rows = yield* q.all(
    q.orm
      .selectDistinct({ agent: u.agent, model: u.model })
      .from(u)
      .where(isNotNull(u.model))
      .orderBy(u.agent, u.model),
  );
  return rows.flatMap(({ agent, model }) => (model === null ? [] : [{ agent, model }]));
}

/* Why: A model that models.dev no longer lists keeps its last price, which was real, so older
 * turns don't turn unknown.
 */
export function* saveModelsDevPricesSteps(q: Q, rows: readonly ModelsDevPriceRow[], now: number) {
  const table = q.t.modelsDevPrice;
  for (const { agent, model, ...rates } of rows) {
    const values = { ...rates, fetchedAt: now };
    yield* q.exec(
      q.orm
        .insert(table)
        .values({ agent, model, ...values })
        .onConflictDoUpdate({ target: [table.agent, table.model], set: values }),
    );
  }
}

export function* modelsDevPricesSteps(q: Q) {
  const table = q.t.modelsDevPrice;
  return yield* q.all(q.orm.select().from(table).orderBy(table.agent, table.model));
}
