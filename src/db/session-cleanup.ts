import { type Q, type Db } from "./db";

export function* blockLinearSessionCleanupSteps(q: Q, sessionId: string) {
  yield* q.exec(
    q.orm.insert(q.t.linearSessionCleanupBlock).values({ sessionId }).onConflictDoNothing(),
  );
}

export async function blockLinearSessionCleanup(db: Db, sessionId: string): Promise<void> {
  await db.run((q) => blockLinearSessionCleanupSteps(q, sessionId));
}
