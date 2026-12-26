import { eq } from "drizzle-orm";
import type { Q, Steps } from "./db";

export function* storedSignInSteps(q: Q): Steps<"linear" | null> {
  const t = q.t.workspaceMode;
  const row = yield* q.one(q.orm.select({ signIn: t.signIn }).from(t).where(eq(t.id, 1)));
  return row?.signIn ?? null;
}

/* Invariant: Finds out from stored data whether people sign in to this Paws with Linear, and stores that. Only a Linear sign-in gives a workspace its Linear organization, so a workspace without one signs in with GitHub, also when it uses the Linear plugin. */
export function* keepLinearSignInSteps(q: Q, linearSignInSaved: boolean): Steps<"linear" | null> {
  const stored = yield* storedSignInSteps(q);
  if (stored !== null) return stored;
  const { workspace, linearInstallationPermission, workspaceMode } = q.t;
  const workspaces = yield* q.all(
    q.orm.select({ organizationId: workspace.linearOrganizationId }).from(workspace),
  );
  const linear =
    workspaces.length > 0
      ? workspaces.some(({ organizationId }) => organizationId !== null)
      : linearSignInSaved ||
        (yield* q.all(q.orm.select().from(linearInstallationPermission).limit(1))).length > 0;
  if (!linear) return null;
  yield* q.exec(
    q.orm
      .insert(workspaceMode)
      .values({ id: 1, mode: "connected", signIn: "linear" })
      .onConflictDoUpdate({ target: workspaceMode.id, set: { signIn: "linear" } }),
  );
  return "linear";
}
