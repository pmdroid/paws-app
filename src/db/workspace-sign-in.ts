import { eq } from "drizzle-orm";
import type { Q, Steps } from "./db";

/* Invariant: How people sign in, from stored data, or null when nothing says it yet. A workspace always decides: only a Linear sign-in gives it its Linear organization, so one without signs in with GitHub, also when it uses the Linear plugin or an older start stored `linear`. */
export function* storedSignInSteps(q: Q): Steps<"linear" | "github" | null> {
  const { workspace, workspaceMode } = q.t;
  const workspaces = yield* q.all(
    q.orm.select({ organizationId: workspace.linearOrganizationId }).from(workspace),
  );
  if (workspaces.length > 0)
    return workspaces.some(({ organizationId }) => organizationId !== null) ? "linear" : "github";
  const row = yield* q.one(
    q.orm
      .select({ signIn: workspaceMode.signIn })
      .from(workspaceMode)
      .where(eq(workspaceMode.id, 1)),
  );
  return row?.signIn ?? null;
}

export function* linearInstallationKnownSteps(q: Q): Steps<boolean> {
  return (yield* q.all(q.orm.select().from(q.t.linearInstallationPermission).limit(1))).length > 0;
}

export function* keepLinearSignInSteps(q: Q): Steps<void> {
  const { workspaceMode } = q.t;
  yield* q.exec(
    q.orm
      .insert(workspaceMode)
      .values({ id: 1, mode: "connected", signIn: "linear" })
      .onConflictDoUpdate({ target: workspaceMode.id, set: { signIn: "linear" } }),
  );
}
