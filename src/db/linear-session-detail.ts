import { and, eq } from "drizzle-orm";
import type { Q, Steps } from "./db";
import { itemOwnerScopeRowSteps } from "./runner-eligibility";
import { readSettingSectionsSteps } from "./settings";
import { workspaceMemberUsableWhere } from "./workspace";

export function* memberLinearSessionDetailSteps(
  q: Q,
  workspaceId: string,
  userId: string,
): Steps<string | null> {
  const { workspaceMember } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ detail: workspaceMember.linearSessionDetail })
      .from(workspaceMember)
      .where(and(eq(workspaceMember.workspaceId, workspaceId), eq(workspaceMember.userId, userId))),
  );
  return row?.detail ?? null;
}

export function* setMemberLinearSessionDetailSteps(
  q: Q,
  workspaceId: string,
  userId: string,
  detail: string | null,
): Steps<boolean> {
  const { workspaceMember } = q.t;
  const rows = yield* q.all(
    q.orm
      .update(workspaceMember)
      .set({ linearSessionDetail: detail })
      .where(and(eq(workspaceMember.workspaceId, workspaceId), eq(workspaceMember.userId, userId)))
      .returning({ userId: workspaceMember.userId }),
  );
  return rows.length > 0;
}

const DETAILS = ["quiet", "standard", "detailed"] as const;
const detailOf = (value: unknown) => DETAILS.find((detail) => detail === value);

export function* itemSessionDetailSteps(q: Q, itemId: string): Steps<(typeof DETAILS)[number]> {
  const scope = yield* itemOwnerScopeRowSteps(q, itemId);
  const userId = scope?.startedBy ?? scope?.ownerUserId;
  if (scope?.workspaceId && userId) {
    const { workspaceMember } = q.t;
    const member = yield* q.one(
      q.orm
        .select({ detail: workspaceMember.linearSessionDetail })
        .from(workspaceMember)
        .where(
          and(
            eq(workspaceMember.workspaceId, scope.workspaceId),
            eq(workspaceMember.userId, userId),
            workspaceMemberUsableWhere(workspaceMember),
          ),
        ),
    );
    const chosen = detailOf(member?.detail);
    if (chosen) return chosen;
  }
  const section = (yield* readSettingSectionsSteps(q, ["linear_session"]))["linear_session"];
  return detailOf((section as { detail?: unknown } | null | undefined)?.detail) ?? "standard";
}
