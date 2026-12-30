import { and, eq, notInArray } from "drizzle-orm";
import { type Q } from "./db";
import { clearWaitSteps, recordWaitSteps } from "./wait-record";

export function* itemWaitSinceSteps(q: Q, itemId: string, version: number, now: number) {
  const record = yield* recordWaitSteps(
    q,
    { itemId, reason: "item_clock", detail: { version } },
    now,
  );
  return record.since;
}

export function* keepItemWaitsSteps(q: Q, itemIds: readonly string[]) {
  const { waitRecord } = q.t;
  const obsolete = yield* q.all(
    q.orm
      .select({ itemId: waitRecord.itemId })
      .from(waitRecord)
      .where(and(eq(waitRecord.reason, "item_clock"), notInArray(waitRecord.itemId, [...itemIds]))),
  );
  const now = Date.now();
  for (const { itemId } of obsolete) yield* clearWaitSteps(q, itemId, "item_clock", now);
}
