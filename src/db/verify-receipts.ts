import { and, eq, inArray, sql } from "drizzle-orm";
import type { Q, Steps } from "./db";

type Receipt = { key: string; verdict: unknown };

export function* verifyReceiptSteps(q: Q, itemId: string, binding: string): Steps<Receipt | null> {
  const { verifyReceipt: r } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ key: r.key, verdict: r.verdict })
      .from(r)
      .where(and(eq(r.itemId, itemId), eq(r.binding, binding))),
  );
  return row ?? null;
}

export function* keepVerifyReceiptSteps(
  q: Q,
  itemId: string,
  binding: string,
  { key, verdict }: Receipt,
  now: number,
): Steps<void> {
  yield* q.exec(
    q.orm
      .insert(q.t.verifyReceipt)
      .values({ itemId, binding, key, verdict, createdAt: now })
      .onConflictDoNothing(),
  );
}

/* Invariant: Forgets the answers of this work that failed a check, and gives them back. A pass and an approval stay. */
export function* dropFailedVerifyReceiptsSteps(
  q: Q,
  itemId: string,
): Steps<{ binding: string; key: string }[]> {
  const { verifyReceipt: r } = q.t;
  return yield* q.all(
    q.orm
      .delete(r)
      .where(
        and(
          eq(r.itemId, itemId),
          inArray(sql<string>`${r.verdict}->>'kind'`, ["fail", "send_back"]),
        ),
      )
      .returning({ binding: r.binding, key: r.key }),
  );
}
