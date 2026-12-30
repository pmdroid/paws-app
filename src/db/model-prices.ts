import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import type { Q } from "./db";

export type ModelsDevPriceRow = {
  agent: string;
  model: string;
  inputMicros: number;
  cachedReadMicros: number;
  cachedWriteMicros: number | null;
  outputMicros: number;
};

/* Why: Upgrading a Paws that already used the public catalog offers its package to an admin.
 * A provider with its own list does not depend on a public catalog. */
export function* hasPublicCatalogSteps(q: Q, providers: readonly string[]) {
  const { modelsDevPrice: price, inferenceModel: model } = q.t;
  return (
    !!(yield* q.one(q.orm.select({ id: price.model }).from(price).limit(1))) ||
    !!(yield* q.one(
      q.orm
        .select({ id: model.model })
        .from(model)
        .where(inArray(model.provider, [...providers]))
        .limit(1),
    ))
  );
}

export function* seenAgentModelsSteps(q: Q) {
  const u = q.t.agentUsage;
  const rows = yield* q.all(
    q.orm
      .selectDistinct({ agent: u.agent, model: u.model })
      .from(u)
      .where(and(isNotNull(u.model), isNull(u.provider)))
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

export type InferenceModelRow = Omit<
  Q["t"]["inferenceModel"]["$inferSelect"],
  "provider" | "listed" | "fetchedAt"
>;

/* Invariant: Takes one provider's whole list. A model that left it keeps its last price for older
 * work, and `listed` keeps it out of new work.
 */
export function* saveInferenceModelsSteps(
  q: Q,
  provider: string,
  rows: readonly InferenceModelRow[],
  now: number,
) {
  const table = q.t.inferenceModel;
  const models = [...new Map(rows.map((row) => [row.model, row])).values()];
  const names = models.map(({ model }) => model);
  yield* q.exec(
    q.orm
      .update(table)
      .set({ listed: false })
      .where(and(eq(table.provider, provider), notInArray(table.model, names))),
  );
  if (!models.length) return;
  const fresh = (column: { name: string }) => sql`excluded.${sql.identifier(column.name)}`;
  yield* q.exec(
    q.orm
      .insert(table)
      .values(models.map((row) => ({ ...row, provider, listed: true, fetchedAt: now })))
      .onConflictDoUpdate({
        target: [table.provider, table.model],
        set: {
          label: fresh(table.label),
          contextTokens: fresh(table.contextTokens),
          tools: fresh(table.tools),
          protocols: fresh(table.protocols),
          inputMicros: fresh(table.inputMicros),
          cachedReadMicros: fresh(table.cachedReadMicros),
          cachedWriteMicros: fresh(table.cachedWriteMicros),
          outputMicros: fresh(table.outputMicros),
          listed: fresh(table.listed),
          fetchedAt: fresh(table.fetchedAt),
        },
      }),
  );
}

export function* inferenceModelSteps(q: Q, provider: string, model: string) {
  const table = q.t.inferenceModel;
  return yield* q.one(
    q.orm
      .select()
      .from(table)
      .where(and(eq(table.provider, provider), eq(table.model, model))),
  );
}

export function* codingModelsSteps(q: Q, provider: string) {
  const table = q.t.inferenceModel;
  return yield* q.all(
    q.orm
      .select({ model: table.model, protocols: table.protocols })
      .from(table)
      .where(and(eq(table.provider, provider), eq(table.listed, true), eq(table.tools, true)))
      .orderBy(asc(table.model)),
  );
}

/* Invariant: The preferred models first, then the cheapest. A free model answers without credit, so it is left out. */
export function* paidModelsSteps(q: Q, provider: string, preferred: readonly string[]) {
  const table = q.t.inferenceModel;
  const price = sql`${table.inputMicros} + ${table.outputMicros}`;
  return yield* q.all(
    q.orm
      .select({ model: table.model, protocols: table.protocols })
      .from(table)
      .where(
        and(
          eq(table.provider, provider),
          eq(table.listed, true),
          eq(table.tools, true),
          or(isNull(price), gt(price, 0)),
        ),
      )
      .orderBy(
        ...(preferred.length ? [desc(inArray(table.model, [...preferred]))] : []),
        asc(price),
        asc(table.model),
      )
      .limit(4),
  );
}

export function* hasInferenceModelsSteps(q: Q, provider: string) {
  const table = q.t.inferenceModel;
  const row = yield* q.one(
    q.orm
      .select({ model: table.model })
      .from(table)
      .where(and(eq(table.provider, provider), eq(table.listed, true)))
      .limit(1),
  );
  return row !== undefined;
}
