import { asc, eq } from "drizzle-orm";
import type { Q, Steps } from "./db";

export type RunToolRead = {
  runId: string;
  workspaceId: string;
  memberId: string;
  destination: "planning" | "code";
  grantId: string;
  connectionId: string;
  operation: string;
  resource: string;
};

/** Records the grants a turn's released answers depended on. Repeats are kept once. */
export function* recordRunToolReadsSteps(
  q: Q,
  itemId: string,
  reads: readonly RunToolRead[],
  now: number,
): Steps<void> {
  if (!reads.length) return;
  yield* q.exec(
    q.orm
      .insert(q.t.runToolRead)
      .values(reads.map((read) => ({ ...read, itemId, createdAt: now })))
      .onConflictDoNothing(),
  );
}

/** Every grant any run of the item read, oldest first. */
export function* itemToolReadsSteps(q: Q, itemId: string): Steps<RunToolRead[]> {
  const { runToolRead } = q.t;
  const rows = yield* q.all(
    q.orm
      .select()
      .from(runToolRead)
      .where(eq(runToolRead.itemId, itemId))
      .orderBy(asc(runToolRead.createdAt)),
  );
  return rows.map(({ itemId: _item, createdAt: _at, destination, ...read }) => ({
    ...read,
    destination: destination === "planning" ? "planning" : "code",
  }));
}
