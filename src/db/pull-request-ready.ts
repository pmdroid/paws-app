import { and, eq } from "drizzle-orm";
import type { Q } from "./db";
import { ownerWorkspaceSteps } from "./item-workspace";

export type ReadyChoice = { mode: "green_and_quiet" | "checks_passed" | "never"; minutes: number };
const initial: ReadyChoice = { mode: "green_and_quiet", minutes: 10 };
function choice(
  row: { pullRequestReady: string | null; pullRequestQuietMinutes: number | null } | undefined,
): ReadyChoice | null {
  const mode = row?.pullRequestReady;
  if (!row || !(mode === "green_and_quiet" || mode === "checks_passed" || mode === "never"))
    return null;
  return { mode, minutes: row.pullRequestQuietMinutes ?? 10 };
}
export function* readySettingsSteps(q: Q, workspaceId: string, update?: ReadyChoice) {
  const w = q.t.workspace;
  const workspace = eq(w.id, workspaceId);
  if (update)
    yield* q.exec(
      q.orm
        .update(w)
        .set({ pullRequestReady: update.mode, pullRequestQuietMinutes: update.minutes })
        .where(workspace),
    );
  return choice(yield* q.one(q.orm.select().from(w).where(workspace))) ?? initial;
}
export function* pullPreferenceSteps(q: Q, itemId: string) {
  const { itemPullRequest } = q.t;
  const pull = yield* q.one(
    q.orm.select().from(itemPullRequest).where(eq(itemPullRequest.itemId, itemId)),
  );
  const workspaceId = yield* ownerWorkspaceSteps(q, itemId);
  const defaults = workspaceId ? yield* readySettingsSteps(q, workspaceId) : initial;
  return { pull, defaults };
}
export function* markedReadySteps(
  q: Q,
  itemId: string,
  number: number,
  now: number,
  converted = false,
) {
  const t = q.t.itemPullRequest;
  yield* q.exec(
    q.orm
      .update(t)
      .set({ readyMarkedAt: now, draft: converted ? 1 : 0 })
      .where(and(eq(t.itemId, itemId), eq(t.pullNumber, number))),
  );
}
