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
export function* readySettingsSteps(
  q: Q,
  who: { workspaceId: string; userId: string | null },
  update?: { workspace: boolean; choice: ReadyChoice | null },
) {
  const { workspace: w, workspaceMember: m } = q.t;
  const workspace = eq(w.id, who.workspaceId);
  const member = who.userId
    ? and(eq(m.workspaceId, who.workspaceId), eq(m.userId, who.userId))
    : undefined;
  if (update) {
    if (update.workspace && update.choice)
      yield* q.exec(
        q.orm
          .update(w)
          .set({
            pullRequestReady: update.choice.mode,
            pullRequestQuietMinutes: update.choice.minutes,
          })
          .where(workspace),
      );
    if (!update.workspace && member)
      yield* q.exec(
        q.orm
          .update(m)
          .set({
            pullRequestReady: update.choice?.mode ?? null,
            pullRequestQuietMinutes: update.choice?.minutes ?? null,
          })
          .where(member),
      );
  }
  const defaults = choice(yield* q.one(q.orm.select().from(w).where(workspace))) ?? initial;
  const personal = member ? choice(yield* q.one(q.orm.select().from(m).where(member))) : null;
  return { defaults, personal };
}
export function* pullPreferenceSteps(q: Q, itemId: string) {
  const { workStart, workItem, itemPullRequest } = q.t;
  const pull = yield* q.one(
    q.orm.select().from(itemPullRequest).where(eq(itemPullRequest.itemId, itemId)),
  );
  const workspaceId = yield* ownerWorkspaceSteps(q, itemId);
  if (!workspaceId) return { pull, preference: initial };
  const start = yield* q.one(q.orm.select().from(workStart).where(eq(workStart.itemId, itemId)));
  const item = yield* q.one(
    q.orm.select({ owner: workItem.ownerUserId }).from(workItem).where(eq(workItem.id, itemId)),
  );
  const { personal, defaults } = yield* readySettingsSteps(q, {
    workspaceId,
    userId: start ? start.startedBy : (item?.owner ?? null),
  });
  return { pull, preference: personal ?? defaults };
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
