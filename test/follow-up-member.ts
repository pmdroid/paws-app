import { putWorkspaceUser, syncWorkspaceMember, type Db } from "../src/db";

export async function followUpMember(db: Db, linearUserId: string, source?: string, repo = "app") {
  await putWorkspaceUser(db, { id: "ada", linearUserId, name: "Ada", email: "ada@example.test" });
  await syncWorkspaceMember(db, {
    workspaceId: "workspace",
    userId: "ada",
    role: "admin",
    active: true,
    teamIds: ["team"],
    now: 1,
  });
  if (source)
    await db.run((q) =>
      q.exec(
        q.orm
          .insert(q.t.repositoryCatalog)
          .values({
            repository: "acme/" + repo,
            owner: "acme",
            repo,
            remoteUrl: source,
            defaultBranch: "main",
            refreshedAt: 1,
          })
          .onConflictDoNothing(),
      ),
    );
}
