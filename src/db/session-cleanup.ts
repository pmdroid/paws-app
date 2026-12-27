import { type Q } from "./db";

export function* blockLinearSessionCleanupSteps(q: Q, sessionId: string) {
  yield* q.exec(
    q.orm.insert(q.t.linearSessionCleanupBlock).values({ sessionId }).onConflictDoNothing(),
  );
}
