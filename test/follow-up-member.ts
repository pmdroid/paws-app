import { putWorkspaceUser, syncWorkspaceMember, type Db } from "../src/db";

export async function followUpMember(db: Db, linearUserId: string) {
  await putWorkspaceUser(db, { id: "ada", linearUserId, name: "Ada", email: "ada@example.test" });
  await syncWorkspaceMember(db, {
    workspaceId: "workspace",
    userId: "ada",
    role: "admin",
    active: true,
    teamIds: ["team"],
    now: 1,
  });
}
