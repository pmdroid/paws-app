import { isNotNull } from "drizzle-orm";
import { putWorkspaceUser, syncWorkspaceMember, type Db } from "../../src/db";
import { workspaceId } from "../../src/workspace";
import { migratedHome, storeHomeLinearToken } from "../helpers";

export const fixtureLinearToken = () => ({
  accessToken: "fixture-access",
  refreshToken: null,
  expiresAtMs: Date.now() + 24 * 60 * 60_000,
  scope: null,
  actor: "app" as const,
});

/* Why: A Paws in Linear sign-in mode starts only with a Linear sign-in in its Linear install, so a process fixture gets one before its first start. */
export async function signedInLinearHome(home: string): Promise<string> {
  await migratedHome(home);
  await storeHomeLinearToken(home, fixtureLinearToken());
  return home;
}

export async function addLinearAdministrator(store: Db, now: number) {
  const workspace = await store.run((q) =>
    q.one(
      q.orm
        .select({ id: q.t.workspace.id, name: q.t.workspace.name })
        .from(q.t.workspace)
        .where(isNotNull(q.t.workspace.linearOrganizationId))
        .limit(1),
    ),
  );
  const userId = await putWorkspaceUser(store, {
    id: workspaceId(),
    linearUserId: "owner",
    name: "Owner",
    email: "owner@example.invalid",
  });
  await syncWorkspaceMember(store, {
    workspaceId: workspace!.id,
    userId,
    role: "admin",
    active: true,
    teamIds: [],
    now,
  });
  return { userId, workspace: workspace! };
}
