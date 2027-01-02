import type { RepositoryPermission } from "../src/core";
import { and, eq, isNull } from "drizzle-orm";
import {
  beginGitHubAttribution,
  consumeGitHubAttributionRequest,
  insertStartedRunSteps,
  ownerWorkspaceSteps,
  linkedIdentityMemberSteps,
  linkIdentitySteps,
  putWorkspaceUser,
  saveGitHubAttribution,
  syncWorkspaceMember,
  type Db,
} from "../src/db";
import { issueWorkspaceSession } from "../src/workspace";
import { insertWorkStartSteps, seed } from "./pglite-fixtures";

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

export async function startWithReviewers(
  db: Db,
  itemId: string,
  logins: [string, ...string[]],
  start: "dashboard" | "linear",
) {
  const workspaceId = "workspace";
  await seed(
    db,
    (q) => q.orm.insert(q.t.workspace).values({ id: workspaceId, name: "Workspace", createdAt: 0 }),
    (q) =>
      q.orm.insert(q.t.workspaceUser).values(
        logins.map((login) => ({
          id: login,
          githubId: githubUserId(login),
          name: login,
          email: `${githubUserId(login)}+${login}@users.noreply.github.com`,
        })),
      ),
    (q) =>
      q.orm.insert(q.t.workspaceMember).values(
        logins.map((userId) => ({
          workspaceId,
          userId,
          role: "member" as const,
          source: "invite" as const,
          active: 1,
          checkedAt: 0,
        })),
      ),
  );
  const starter = { workspaceId, userId: logins[0] };
  const issue =
    start === "linear"
      ? {
          issueProvider: "linear",
          issueExternalId: "issue",
          issueInstance: "linear",
          issueKey: "ENG-1",
        }
      : {};
  let owner = starter;
  if (start === "linear") {
    const installId = "install";
    const externalId = "delegating-user";
    await seed(db, (q) =>
      q.orm.insert(q.t.issueSourceInstall).values({
        id: installId,
        workspaceId,
        source: "linear",
        instance: "linear",
        state: "connected",
        accountId: "org",
        connectedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      }),
    );
    await db.transaction((q) =>
      linkIdentitySteps(q, { ...starter, installId, externalId, linkedBy: "connect", now: 1 }),
    );
    const linked = await db.run((q) => linkedIdentityMemberSteps(q, installId, externalId));
    if (!linked) throw new Error("Missing linked issue owner");
    owner = linked;
  }
  await seed(db, (q) =>
    q.orm.insert(q.t.workItem).values({
      id: itemId,
      delegationId: itemId,
      title: "Work item",
      state: "queued",
      branchName: `paws/${itemId}`,
      position: 0,
      createdAt: 1,
      ownerUserId: owner.userId,
      ...issue,
    }),
  );
  await db.transaction(function* (q) {
    yield* insertWorkStartSteps(q, itemId, owner);
    yield* insertStartedRunSteps(q, itemId, 1);
  });
}

export async function linkReviewers(
  db: Db,
  itemId: string,
  logins: readonly string[],
): Promise<void> {
  const workspaceId = (await db.run((q) => ownerWorkspaceSteps(q, itemId))) ?? "workspace";
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workspace)
      .values({ id: workspaceId, name: "Workspace", createdAt: 0 })
      .onConflictDoNothing(),
  );
  for (const login of logins) {
    const userId = `user-${login}`;
    await putWorkspaceUser(db, {
      id: userId,
      linearUserId: userId,
      name: login,
      email: `${login}@example.invalid`,
    });
    await syncWorkspaceMember(db, {
      workspaceId,
      userId,
      role: "member",
      active: true,
      teamIds: ["team"],
      now: 0,
    });
    const session = await issueWorkspaceSession(db, { workspaceId, userId, now: 0 });
    const binding = { workspaceId, userId, sessionHash: session.session.tokenHash };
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
  if (logins.length)
    await seed(db, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ ownerUserId: `user-${logins[0]}` })
        .where(and(eq(q.t.workItem.id, itemId), isNull(q.t.workItem.ownerUserId))),
    );
}
