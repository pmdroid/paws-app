import { eq } from "drizzle-orm";
import type { Q, Steps } from "./db";

export type StoredWorkspaceMode = "local" | "connected";

export function* storedWorkspaceModeSteps(q: Q): Steps<StoredWorkspaceMode | null> {
  const t = q.t.workspaceMode;
  const row = yield* q.one(q.orm.select({ mode: t.mode }).from(t).where(eq(t.id, 1)));
  return row?.mode ?? null;
}

/* Invariant: The first stored mode stays. A second start waits on the row of the first one, then reads what won. */
export function* claimWorkspaceModeSteps(
  q: Q,
  mode: StoredWorkspaceMode,
): Steps<{ mode: StoredWorkspaceMode; claimed: boolean }> {
  const t = q.t.workspaceMode;
  const claimed = yield* q.all(
    q.orm.insert(t).values({ id: 1, mode }).onConflictDoNothing().returning({ mode: t.mode }),
  );
  if (claimed.length === 1) return { mode, claimed: true };
  const stored = yield* storedWorkspaceModeSteps(q);
  if (stored === null) throw new Error("The mode of this Paws could not be stored.");
  return { mode: stored, claimed: false };
}
