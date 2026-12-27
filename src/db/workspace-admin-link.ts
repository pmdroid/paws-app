import { and, asc, eq, isNotNull, isNull } from "drizzle-orm";
import type { Q } from "./db";
import { auditWorkspaceAccessSteps, workspaceMemberUsableWhere } from "./workspace";

export type AdminLinkMember = { workspaceId: string; userId: string; name: string; email: string };

/* Invariant: The admins who can sign in now. The owner of a local Paws is not one: nobody signs in there. */
export function* signedInAdminsSteps(q: Q) {
  const { workspaceMember: m, workspaceUser: u, workspace: w } = q.t;
  return yield* q.all(
    q.orm
      .select({ workspaceId: m.workspaceId, userId: m.userId, name: u.name, email: u.email })
      .from(m)
      .innerJoin(u, eq(u.id, m.userId))
      .innerJoin(w, eq(w.id, m.workspaceId))
      .where(
        and(
          workspaceMemberUsableWhere(m),
          eq(m.role, "admin"),
          isNull(w.linearOrganizationId),
          isNotNull(u.githubId),
        ),
      )
      .orderBy(asc(u.name), asc(u.id)),
  );
}

/* Security: Only the newest link of a person works. */
export function* saveAdminLinkSteps(
  q: Q,
  input: { tokenHash: string; workspaceId: string; userId: string; expiresAt: number; now: number },
) {
  const { tokenHash, workspaceId, userId, expiresAt, now } = input;
  const { workspaceAdminLink: link } = q.t;
  yield* q.exec(q.orm.delete(link).where(eq(link.userId, userId)));
  yield* q.exec(q.orm.insert(link).values({ tokenHash, workspaceId, userId, expiresAt }));
  yield* auditWorkspaceAccessSteps(q, {
    workspaceId,
    userId,
    action: "admin_link.created",
    subject: userId,
    now,
  });
}

/* Security: Reading a link deletes it, so it opens Paws once. */
export function* takeAdminLinkSteps(q: Q, tokenHash: string, now: number) {
  const { workspaceAdminLink: link } = q.t;
  const [row] = yield* q.all(q.orm.delete(link).where(eq(link.tokenHash, tokenHash)).returning());
  return row !== undefined && row.expiresAt > now ? row : null;
}
