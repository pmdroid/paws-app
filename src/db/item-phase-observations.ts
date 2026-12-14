import { and, eq, inArray, notInArray } from "drizzle-orm";
import { ulid } from "../core";
import { type Db, type Q, type Steps } from "./db";
import type { RunnerVerdictsMissing } from "./runner-verdicts";

export type ItemPhaseObservation = {
  itemId: string;
  operationId: string;
  source: string;
  code: string;
  itemVersion: number;
  runId: string | null;
  generation: number | null;
  context: Record<string, unknown>;
  startedAt: number;
  lastSignalAt: number;
};

export type ItemPhaseObservationInput = {
  itemId: string;
  source: string;
  code: string;
  itemVersion: number;
  context: Record<string, unknown>;
  volatile?: readonly string[];
  runId?: string | null;
  generation?: number | null;
  now: number;
};

function subject(context: Record<string, unknown>, volatile: readonly string[]): string {
  const kept = Object.entries(context)
    .filter(([key, value]) => !volatile.includes(key) && value !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(kept);
}

export function* beginItemPhaseObservationSteps(
  q: Q,
  input: ItemPhaseObservationInput,
): Steps<string> {
  const { itemPhaseObservation: o } = q.t;
  const volatile = input.volatile ?? [];
  const current = yield* q.all(
    q.orm
      .select({ operationId: o.operationId, code: o.code, context: o.context })
      .from(o)
      .where(and(eq(o.itemId, input.itemId), eq(o.source, input.source))),
  );
  const values = {
    code: input.code,
    itemVersion: input.itemVersion,
    runId: input.runId ?? null,
    generation: input.generation ?? null,
    context: input.context,
    lastSignalAt: input.now,
  };
  const same = current.find(
    (row) =>
      row.code === input.code &&
      subject(row.context as Record<string, unknown>, volatile) ===
        subject(input.context, volatile),
  );
  if (same) {
    yield* q.exec(
      q.orm
        .update(o)
        .set(values)
        .where(and(eq(o.itemId, input.itemId), eq(o.operationId, same.operationId))),
    );
    return same.operationId;
  }
  if (current.length)
    yield* q.exec(
      q.orm.delete(o).where(and(eq(o.itemId, input.itemId), eq(o.source, input.source))),
    );
  const operationId = ulid();
  yield* q.exec(
    q.orm.insert(o).values({
      itemId: input.itemId,
      operationId,
      source: input.source,
      startedAt: input.now,
      ...values,
    }),
  );
  return operationId;
}

export function* endItemPhaseObservationSteps(
  q: Q,
  itemId: string,
  operationId: string,
): Steps<void> {
  const { itemPhaseObservation: o } = q.t;
  yield* q.exec(q.orm.delete(o).where(and(eq(o.itemId, itemId), eq(o.operationId, operationId))));
}

export function* itemPhaseObservationsSteps(
  q: Q,
  itemIds: readonly string[],
): Steps<ItemPhaseObservation[]> {
  if (itemIds.length === 0) return [];
  const { itemPhaseObservation: o } = q.t;
  const rows = yield* q.all(
    q.orm
      .select()
      .from(o)
      .where(inArray(o.itemId, [...itemIds])),
  );
  return rows.map((row) => ({ ...row, context: row.context as Record<string, unknown> }));
}

export function* savePlacementObservationsSteps(
  q: Q,
  missing: ReadonlyMap<string, { verdict: RunnerVerdictsMissing; itemVersion: number }>,
  now: number,
): Steps<void> {
  const { itemPhaseObservation: o } = q.t;
  yield* q.exec(
    q.orm
      .delete(o)
      .where(and(eq(o.source, "placement"), notInArray(o.itemId, ["", ...missing.keys()]))),
  );
  for (const [itemId, { verdict, itemVersion }] of missing)
    yield* beginItemPhaseObservationSteps(q, {
      itemId,
      source: "placement",
      code: verdict.missing,
      itemVersion,
      context: {
        missing: verdict.missing,
        read: verdict.read,
        access: verdict.access,
        denied: verdict.denied,
        vmDetail: verdict.vmDetail,
      },
      volatile: ["vmDetail"],
      now,
    });
}

export function* advanceItemPhaseObservationSteps(
  q: Q,
  input: { itemId: string; operationId: string; code: string; context: Record<string, unknown> },
  now: number,
): Steps<void> {
  const { itemPhaseObservation: o } = q.t;
  yield* q.exec(
    q.orm
      .update(o)
      .set({ code: input.code, context: input.context, startedAt: now, lastSignalAt: now })
      .where(and(eq(o.itemId, input.itemId), eq(o.operationId, input.operationId))),
  );
}

export type ItemPhaseOperationInput = {
  itemId: string;
  operationId: string;
  source: string;
  code: string;
  runId: string;
  now: () => number;
};

export function itemPhaseOperation(store: Db, input: ItemPhaseOperationInput) {
  const { itemId, source, runId, now } = input;
  let operationId = input.operationId;
  return {
    begin: (context: Record<string, unknown> = {}, code = input.code) =>
      store.transaction(function* (q) {
        const { itemPhaseObservation: o, workItem } = q.t;
        const item = yield* q.one(
          q.orm.select({ version: workItem.version }).from(workItem).where(eq(workItem.id, itemId)),
        );
        if (!item) return;
        const current = yield* q.all(
          q.orm
            .select({ operationId: o.operationId, code: o.code, itemVersion: o.itemVersion })
            .from(o)
            .where(and(eq(o.itemId, itemId), eq(o.source, source))),
        );
        const same = current.find((row) => row.code === code && row.itemVersion === item.version);
        if (same) {
          operationId = same.operationId;
          return;
        }
        if (current.length)
          yield* q.exec(q.orm.delete(o).where(and(eq(o.itemId, itemId), eq(o.source, source))));
        const at = now();
        yield* q.exec(
          q.orm.insert(o).values({
            itemId,
            operationId,
            source,
            code,
            itemVersion: item.version,
            runId,
            context,
            startedAt: at,
            lastSignalAt: at,
          }),
        );
      }),
    advance: (code: string, context: Record<string, unknown> = {}) =>
      store.transaction((q) =>
        advanceItemPhaseObservationSteps(q, { itemId, operationId, code, context }, now()),
      ),
    end: () =>
      store.transaction(function* (q) {
        const { itemPhaseObservation: o } = q.t;
        yield* q.exec(q.orm.delete(o).where(and(eq(o.itemId, itemId), eq(o.source, source))));
      }),
  };
}
