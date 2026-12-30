import { and, eq } from "drizzle-orm";
import { agentCredentialCiphertextSteps } from "./agent-account-credentials";
import type { Q, Steps } from "./db";
import { providerKeyAccountsSteps } from "./provider-keys";
import { workspaceMemberUsableWhere } from "./workspace";

// Invariant: Key edits and a change of who pays take this lock, so neither can miss the other.
export function* lockWorkspaceKeysSteps(q: Q, workspaceId: string): Steps<void> {
  const w = q.t.workspace;
  yield* q.one(
    q.orm.select({ id: w.id }).from(w).where(eq(w.id, workspaceId)).for("no key update"),
  );
}

export function* workspaceKeyVersionsSteps(q: Q, workspaceId: string): Steps<string> {
  const versions: string[] = [];
  for (const { id } of yield* providerKeyAccountsSteps(q, { workspaceId, ownerUserId: null }))
    versions.push(`${id}:${(yield* agentCredentialCiphertextSteps(q, id))?.version ?? 0}`);
  return versions.join();
}

// Security: An admin may have lost the role while a provider checked the key.
export function* stillWorkspaceAdminSteps(
  q: Q,
  { workspaceId, userId }: { workspaceId: string; userId: string },
): Steps<boolean> {
  const m = q.t.workspaceMember;
  const admin = yield* q.one(
    q.orm
      .select({ id: m.userId })
      .from(m)
      .where(
        and(
          eq(m.workspaceId, workspaceId),
          eq(m.userId, userId),
          eq(m.role, "admin"),
          workspaceMemberUsableWhere(m),
        ),
      )
      .for("share"),
  );
  return admin !== undefined;
}
