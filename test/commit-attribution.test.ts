import { afterEach, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { memberGitHubCommit } from "../packages/plugin-github/src/helpers";
import {
  beginGitHubAttribution,
  consumeGitHubAttributionRequest,
  githubAttribution,
  itemWorkspaceGitHubMembers,
  revokeGitHubAttribution,
  saveGitHubAttribution,
} from "../src/db";
import {
  delegatorCommitCredit,
  delegatorPullRequestToken,
  issueWorkspaceSession,
} from "../src/workspace";
import { saveAndStartWork } from "../src/work-start";
import { delegatorPullRequestMember } from "../src/index";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";

const fetchSpy = spyOn(globalThis, "fetch");
afterEach(() => fetchSpy.mockClear());

async function fixture() {
  const { db, close } = await tempStore();
  const now = Date.now();
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workspace)
      .values({ id: "workspace", linearOrganizationId: null, name: "Workspace", createdAt: now }),
  );
  const bindings = new Map<string, { userId: string; workspaceId: string; sessionHash: string }>();
  for (const [index, id] of ["lead", "steerer"].entries()) {
    const githubId = index + 10;
    await seed(
      db,
      (q) =>
        q.orm.insert(q.t.workspaceUser).values({
          id,
          githubId,
          name: id,
          email: `${githubId}+${id}-personal@users.noreply.github.com`,
        }),
      (q) =>
        q.orm.insert(q.t.workspaceMember).values({
          workspaceId: "workspace",
          userId: id,
          role: "member",
          source: "invite",
          active: 1,
          checkedAt: now,
        }),
    );
    const session = await issueWorkspaceSession(db, {
      workspaceId: "workspace",
      userId: id,
      now,
    });
    const binding = {
      workspaceId: "workspace",
      userId: id,
      sessionHash: session.session.tokenHash,
    };
    bindings.set(id, binding);
    await beginGitHubAttribution(db, binding, { stateHash: id, browserHash: id, now });
    const { revision } = await consumeGitHubAttributionRequest(db, binding, {
      stateHash: id,
      browserHash: id,
      now,
    });
    await saveGitHubAttribution(
      db,
      binding,
      { id: index + 1, login: id, name: id, email: `${index + 1}+${id}@users.noreply.github.com` },
      revision,
      now,
    );
  }
  const started = await saveAndStartWork(db, {
    actor: { workspaceId: "workspace", userId: "steerer" },
    title: "Fix sorting",
    brief: "Sort the list.",
    mode: "code",
    source: { provider: "linear", externalId: "issue-1", key: "ENG-1" },
    sourceInstance: "linear",
    idempotencyKey: "start:issue-1",
  });
  if (!started.ok) throw new Error(started.refusal.message);
  const { item } = started;
  await seed(db, (q) =>
    q.orm.insert(q.t.workItemScheduling).values({
      itemId: item.id,
      projectId: "project",
      projectKnown: 1,
      priority: 0,
      projectLeadId: "lead",
    }),
  );
  return { db, close, now, item, bindings };
}

test("credit is the delegating member's linked GitHub identity, never the project lead", async () => {
  const f = await fixture();
  try {
    expect(await delegatorCommitCredit(f.db, f.item.id)).toEqual({
      id: 2,
      login: "steerer",
      name: "steerer",
      email: "2+steerer@users.noreply.github.com",
    });
    expect(await githubAttribution(f.db, "workspace", "lead")).not.toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

test("the item's workspace members with linked, unrevoked GitHub accounts may commit to its branch", async () => {
  const f = await fixture();
  try {
    const members = await itemWorkspaceGitHubMembers(f.db, f.item.id);
    const accepts = (id: number) => memberGitHubCommit(members, { id }, { id }, false);
    expect(accepts(1)).toBe(true);
    expect(accepts(2)).toBe(true);
    expect(accepts(10)).toBe(false);
    expect(accepts(11)).toBe(false);
    await revokeGitHubAttribution(f.db, f.bindings.get("lead")!, f.now);
    expect(await itemWorkspaceGitHubMembers(f.db, f.item.id)).toEqual([
      { id: 2, login: "steerer" },
    ]);
    await seed(f.db, (q) =>
      q.orm
        .update(q.t.workspaceMember)
        .set({ active: 0 })
        .where(eq(q.t.workspaceMember.userId, "steerer")),
    );
    expect(await itemWorkspaceGitHubMembers(f.db, f.item.id)).toEqual([]);
  } finally {
    await f.close();
  }
});

test("revoking the credit link suppresses the starter's GitHub sign-in", async () => {
  const f = await fixture();
  try {
    await revokeGitHubAttribution(f.db, f.bindings.get("steerer")!, f.now);
    expect(await delegatorCommitCredit(f.db, f.item.id)).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

for (const scenario of [
  "no-owner",
  "inactive",
  "revoked",
  "not-started",
  "other-workspace",
] as const)
  test(`no credit without a permitted delegating member: ${scenario}`, async () => {
    const f = await fixture();
    try {
      if (scenario === "other-workspace")
        await seed(f.db, (q) =>
          q.orm.insert(q.t.workspace).values({ id: "other", name: "Other", createdAt: f.now }),
        );
      await seed(f.db, (q) => {
        const { workItem, workspaceMember, workStart } = q.t;
        if (scenario === "other-workspace")
          return q.orm.update(workStart).set({ workspaceId: "other" });
        if (scenario === "no-owner") return q.orm.update(workItem).set({ ownerUserId: null });
        if (scenario === "not-started")
          return q.orm.update(workStart).set({ startedAt: null, startedBy: null });
        return q.orm
          .update(workspaceMember)
          .set(scenario === "inactive" ? { active: 0 } : { revokedAt: f.now })
          .where(eq(workspaceMember.userId, "steerer"));
      });
      expect(await delegatorCommitCredit(f.db, f.item.id)).toBeNull();
      expect(
        await delegatorPullRequestToken(f.db, f.item.id, async () => expect.unreachable()),
      ).toBeNull();
    } finally {
      await f.close();
    }
  });

test("the pull request token is the delegator's, only with the setting on and a linked account", async () => {
  const f = await fixture();
  const asked: string[] = [];
  const tokens = new Map([["steerer", "ghu_steerer"]]);
  const userToken = async (workspaceId: string, userId: string) => {
    asked.push(`${workspaceId}/${userId}`);
    return tokens.get(userId) ?? null;
  };
  try {
    expect(await delegatorPullRequestToken(f.db, f.item.id, userToken)).toEqual({
      login: "steerer",
      token: "ghu_steerer",
    });
    expect(asked).toEqual(["workspace/steerer"]);
    tokens.clear();
    expect(await delegatorPullRequestToken(f.db, f.item.id, userToken)).toBeNull();
    tokens.set("steerer", "ghu_steerer");
    await revokeGitHubAttribution(f.db, f.bindings.get("steerer")!, f.now);
    expect(await delegatorPullRequestToken(f.db, f.item.id, userToken)).toBeNull();
    expect(asked).toHaveLength(2);
  } finally {
    await f.close();
  }
});

test("the pull request member waits for workspace access instead of opening as Paws", async () => {
  const f = await fixture();
  const access = Promise.withResolvers<{
    githubUserToken: (workspaceId: string, userId: string) => Promise<string | null>;
  }>();
  try {
    const member = delegatorPullRequestMember(f.db, access.promise)(f.item);
    access.resolve({
      githubUserToken: async (workspaceId, userId) => `ghu_${workspaceId}_${userId}`,
    });
    expect(await member).toEqual({ login: "steerer", token: "ghu_workspace_steerer" });
    expect(await delegatorPullRequestMember(f.db, undefined)(f.item)).toBeNull();
  } finally {
    await f.close();
  }
});
