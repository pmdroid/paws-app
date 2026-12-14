import { and, eq, inArray, ne } from "drizzle-orm";
import type { Db, Q, Steps } from "./db";

export type ItemPhaseObservation = {
  itemId: string;
  operationId: string;
  source: string;
  code: string;
  itemVersion: number;
  runId: string | null;
  generation: number | null;
  context: Record<string, unknown> | null;
  startedAt: number;
  lastSignalAt: number;
};

export type BeginItemPhaseObservation = {
  itemId: string;
  operationId: string;
  source: string;
  code: string;
  runId?: string | null;
  generation?: number | null;
  context?: Record<string, unknown> | null;
  now: number;
};

export function* beginItemPhaseObservationSteps(
  q: Q,
  input: BeginItemPhaseObservation,
): Steps<boolean> {
  const { itemPhaseObservation: o, workItem } = q.t;
  const item = yield* q.one(
    q.orm.select({ version: workItem.version }).from(workItem).where(eq(workItem.id, input.itemId)),
  );
  if (!item) return false;
  yield* q.exec(
    q.orm
      .delete(o)
      .where(
        and(
          eq(o.itemId, input.itemId),
          eq(o.source, input.source),
          ne(o.operationId, input.operationId),
        ),
      ),
  );
  const row = {
    source: input.source,
    code: input.code,
    itemVersion: item.version,
    runId: input.runId ?? null,
    generation: input.generation ?? null,
    context: input.context ?? null,
    startedAt: input.now,
    lastSignalAt: input.now,
  };
  yield* q.exec(
    q.orm
      .insert(o)
      .values({ itemId: input.itemId, operationId: input.operationId, ...row })
      .onConflictDoUpdate({ target: [o.itemId, o.operationId], set: row }),
  );
  return true;
}

export function* advanceItemPhaseObservationSteps(
  q: Q,
  input: {
    itemId: string;
    operationId: string;
    code: string;
    context?: Record<string, unknown> | null;
    now: number;
  },
): Steps<boolean> {
  const { itemPhaseObservation: o } = q.t;
  const rows = yield* q.all(
    q.orm
      .update(o)
      .set({
        code: input.code,
        startedAt: input.now,
        lastSignalAt: input.now,
        ...(input.context === undefined ? {} : { context: input.context }),
      })
      .where(
        and(
          eq(o.itemId, input.itemId),
          eq(o.operationId, input.operationId),
          ne(o.code, input.code),
        ),
      )
      .returning({ itemId: o.itemId }),
  );
  return rows.length > 0;
}

export function* endItemPhaseObservationSteps(
  q: Q,
  input: { itemId: string; operationId: string },
): Steps<void> {
  const { itemPhaseObservation: o } = q.t;
  yield* q.exec(
    q.orm.delete(o).where(and(eq(o.itemId, input.itemId), eq(o.operationId, input.operationId))),
  );
}

export function* itemPhaseObservationsForItemsSteps(
  q: Q,
  itemIds: readonly string[],
): Steps<Map<string, ItemPhaseObservation[]>> {
  const { itemPhaseObservation: o } = q.t;
  const found = new Map<string, ItemPhaseObservation[]>();
  if (!itemIds.length) return found;
  const rows = yield* q.all(
    q.orm
      .select()
      .from(o)
      .where(inArray(o.itemId, [...itemIds]))
      .orderBy(o.itemId, o.startedAt, o.operationId),
  );
  for (const row of rows) {
    const list = found.get(row.itemId) ?? [];
    list.push({ ...row, context: (row.context ?? null) as Record<string, unknown> | null });
    found.set(row.itemId, list);
  }
  return found;
}

export type ItemPhaseOperation = ReturnType<typeof itemPhaseOperation>;

export function itemPhaseOperation(
  store: Pick<Db, "transaction">,
  input: Omit<BeginItemPhaseObservation, "now"> & { now: () => number },
) {
  let state: "idle" | "begun" | "ended" = "idle";
  return {
    begin: async (context?: Record<string, unknown> | null) => {
      if (state !== "idle") return;
      state = "begun";
      await store.transaction((q) =>
        beginItemPhaseObservationSteps(q, {
          ...input,
          ...(context === undefined ? {} : { context }),
          now: input.now(),
        }),
      );
    },
    advance: async (code: string, context?: Record<string, unknown> | null) => {
      if (state !== "begun") return false;
      return store.transaction((q) =>
        advanceItemPhaseObservationSteps(q, {
          itemId: input.itemId,
          operationId: input.operationId,
          code,
          ...(context === undefined ? {} : { context }),
          now: input.now(),
        }),
      );
    },
    end: async () => {
      if (state !== "begun") return;
      state = "ended";
      await store.transaction((q) =>
        endItemPhaseObservationSteps(q, { itemId: input.itemId, operationId: input.operationId }),
      );
    },
  };
}
