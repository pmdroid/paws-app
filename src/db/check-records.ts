import { and, eq } from "drizzle-orm";
import type { CheckRecord } from "../core";
import { type Q } from "./db";

export function* saveCheckRecordSteps(
  q: Q,
  input: { itemId: string; record: CheckRecord; now: number },
) {
  const { checkRecord } = q.t;
  const values = { record: input.record, recordedAt: input.now };
  yield* q.exec(
    q.orm
      .insert(checkRecord)
      .values({ itemId: input.itemId, commitSha: input.record.commit, ...values })
      .onConflictDoUpdate({ target: [checkRecord.itemId, checkRecord.commitSha], set: values }),
  );
}

export function* getCheckRecordSteps(q: Q, itemId: string, commit: string) {
  const { checkRecord } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ record: checkRecord.record })
      .from(checkRecord)
      .where(and(eq(checkRecord.itemId, itemId), eq(checkRecord.commitSha, commit))),
  );
  return (row?.record as CheckRecord | undefined) ?? null;
}
