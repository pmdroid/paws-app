import { eq } from "drizzle-orm";
import {
  beginGitHubAttribution,
  consumeGitHubAttributionRequest,
  getWorkItem,
  putWorkspaceUser,
  recordLinearInstallation,
  saveGitHubAttribution,
  syncWorkspaceMember,
  type Db,
} from "../src/db";
import type { RepositoryPermission } from "../src/github";
import { issueWorkspaceSession } from "../src/workspace";
import { seed } from "./pglite-fixtures";

export function githubUserId(login: string): number {
  return [...login.toLowerCase()].reduce((id, char) => (id * 31 + char.charCodeAt(0)) % 1e9, 7);
}

export function reviewer(login: string, type = login.endsWith("[bot]") ? "Bot" : "User") {
  return { login, id: githubUserId(login), type };
}

export function permissionCalls(answer: RepositoryPermission = "write") {
  const calls: { repository: string; login: string }[] = [];
  return {
    calls,
    repositoryPermission: async (repository: string, login: string) => {
      calls.push({ repository, login });
      return answer;
    },
  };
}

export async function linkReviewers(
  db: Db,
  itemId: string,
  logins: readonly string[],
): Promise<void> {
  const item = await getWorkItem(db, itemId);
  const sessionKey = item?.sessionKey ?? `session-${itemId}`;
  await seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "workspace", linearOrganizationId: "org", name: "Workspace", createdAt: 0 })
        .onConflictDoNothing(),
    (q) => q.orm.update(q.t.workItem).set({ sessionKey }).where(eq(q.t.workItem.id, itemId)),
  );
  await recordLinearInstallation(db, {
    organizationId: "org",
    oauthClientId: "client",
    appUserId: "app",
    sessionId: sessionKey,
    teamId: "team",
    observedAtMs: 0,
  });
  for (const login of logins) {
    const userId = `user-${login}`;
    await putWorkspaceUser(db, {
      id: userId,
      linearUserId: userId,
      name: login,
      email: `${login}@example.invalid`,
    });
    await syncWorkspaceMember(db, {
      workspaceId: "workspace",
      userId,
      role: "member",
      active: true,
      teamIds: ["team"],
      now: 0,
    });
    const session = await issueWorkspaceSession(db, { workspaceId: "workspace", userId, now: 0 });
    const binding = { workspaceId: "workspace", userId, sessionHash: session.session.tokenHash };
    await beginGitHubAttribution(db, binding, { stateHash: login, browserHash: login, now: 0 });
    const { revision } = await consumeGitHubAttributionRequest(db, binding, {
      stateHash: login,
      browserHash: login,
      now: 0,
    });
    const id = githubUserId(login);
    await saveGitHubAttribution(
      db,
      binding,
      { id, login, name: login, email: `${id}+${login}@users.noreply.github.com` },
      revision,
      0,
    );
  }
}
