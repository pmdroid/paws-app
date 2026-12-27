import { expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { policyCoauthors, commitPolicyMessage, policyPullRequestCredit } from "../src/core";
import { standaloneTeamId } from "../src/db";
import { saveAndStartWork, saveWork, startWork } from "../src/work-start";
import { delegatorCommitCredit, delegatorPullRequestToken } from "../src/workspace";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";

const WORKSPACE = "01JZCREDIT000000000000000W";
const STARTER = "01JZCREDIT000000000000000S";
const ADDER = "01JZCREDIT000000000000000A";
const BOT = {
  login: "paws-test[bot]",
  name: "Paws",
  email: "88+paws-test[bot]@users.noreply.github.com",
};

async function fixture() {
  const { db, close } = await tempStore();
  const now = Date.now();
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workspace)
      .values({ id: WORKSPACE, linearOrganizationId: null, name: "Acme", createdAt: now }),
  );
  for (const [id, githubId, login, role] of [
    [STARTER, 7, "ada", "member"],
    [ADDER, 9, "bea", "admin"],
  ] as const) {
    await seed(db, (q) =>
      q.orm.insert(q.t.workspaceUser).values({
        id,
        linearUserId: null,
        githubId,
        name: login === "ada" ? "Ada Lovelace" : "Bea",
        email: `${githubId}+${login}@users.noreply.github.com`,
      }),
    );
    await seed(db, (q) =>
      q.orm.insert(q.t.workspaceMember).values({
        workspaceId: WORKSPACE,
        userId: id,
        role,
        source: "invite",
        active: 1,
        checkedAt: now,
      }),
    );
    await seed(db, (q) =>
      q.orm
        .insert(q.t.workspaceUserTeam)
        .values({ workspaceId: WORKSPACE, userId: id, teamId: standaloneTeamId(WORKSPACE) }),
    );
  }
  await seed(db, (q) =>
    q.orm.insert(q.t.repositoryCatalog).values({
      repository: "acme/widgets",
      owner: "acme",
      repo: "widgets",
      remoteUrl: "https://github.com/acme/widgets.git",
      defaultBranch: "main",
      refreshedAt: now,
    }),
  );
  const start = async (userId = STARTER) => {
    const started = await saveAndStartWork(db, {
      actor: { workspaceId: WORKSPACE, userId },
      idempotencyKey: `credit-${userId}`,
      title: "Sort widgets by colour",
      brief: "Sort the widget list by colour.",
      repository: "acme/widgets",
      mode: "code",
    });
    if (!started.ok) throw new Error(started.refusal.message);
    return started.item.id;
  };
  return { db, close, now, start };
}

test("work started in Paws credits the starter's GitHub sign-in on commits and the pull request", async () => {
  const f = await fixture();
  const fetchSpy = spyOn(globalThis, "fetch");
  try {
    const itemId = await f.start();
    const credit = await delegatorCommitCredit(f.db, itemId);
    expect(credit).toEqual({
      id: 7,
      login: "ada",
      name: "Ada Lovelace",
      email: "7+ada@users.noreply.github.com",
    });
    const policy = { bot: BOT, credit };
    expect(policyCoauthors(policy)).toHaveLength(1);
    expect(commitPolicyMessage("Sort widgets", policy)).toBe(
      "Sort widgets\n\nCo-authored-by: Ada Lovelace <7+ada@users.noreply.github.com>\n",
    );
    expect(policyPullRequestCredit(policy)).toBe("Credit: [@ada](https://github.com/ada)");
    expect(await delegatorPullRequestToken(f.db, itemId, async () => "unused")).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    fetchSpy.mockRestore();
    await f.close();
  }
});

test("the person who starts the work gets the credit, not the person who added it", async () => {
  const f = await fixture();
  try {
    const saved = await saveWork(f.db, {
      actor: { workspaceId: WORKSPACE, userId: ADDER },
      idempotencyKey: "added",
      title: "Sort widgets by colour",
      brief: "Sort the widget list by colour.",
      repository: "acme/widgets",
      mode: "code",
    });
    if (!saved.ok) throw new Error(saved.refusal.message);
    expect(await delegatorCommitCredit(f.db, saved.item.id)).toBeNull();
    expect(await delegatorPullRequestToken(f.db, saved.item.id, async () => "unused")).toBeNull();
    const started = await startWork(f.db, {
      actor: { workspaceId: WORKSPACE, userId: STARTER },
      itemId: saved.item.id,
      expectedVersion: saved.start.version,
    });
    expect(started.ok).toBe(true);
    expect((await delegatorCommitCredit(f.db, saved.item.id))?.login).toBe("ada");
  } finally {
    await f.close();
  }
});

test("a starter's linked GitHub account wins over their sign-in, and a revoked link gives none", async () => {
  const f = await fixture();
  try {
    const itemId = await f.start();
    await seed(f.db, (q) =>
      q.orm.insert(q.t.verifiedGithubAttribution).values({
        workspaceId: WORKSPACE,
        userId: STARTER,
        githubId: 70,
        login: "ada-work",
        name: "Ada at work",
        consentedAt: f.now,
        revision: 1,
      }),
    );
    expect(await delegatorCommitCredit(f.db, itemId)).toEqual({
      id: 70,
      login: "ada-work",
      name: "Ada at work",
      email: "70+ada-work@users.noreply.github.com",
    });
    const token = () =>
      delegatorPullRequestToken(f.db, itemId, async (workspaceId, userId) =>
        workspaceId === WORKSPACE && userId === STARTER ? "starter-token" : null,
      );
    expect(await token()).toEqual({ login: "ada-work", token: "starter-token" });
    await seed(f.db, (q) =>
      q.orm
        .update(q.t.verifiedGithubAttribution)
        .set({ consentedAt: null, revokedAt: f.now })
        .where(eq(q.t.verifiedGithubAttribution.userId, STARTER)),
    );
    expect(await delegatorCommitCredit(f.db, itemId)).toBeNull();
    expect(await token()).toBeNull();
  } finally {
    await f.close();
  }
});

for (const scenario of ["no-github", "private-address", "other-account", "inactive"] as const)
  test(`no credit line without a usable GitHub identity for the starter: ${scenario}`, async () => {
    const f = await fixture();
    try {
      const itemId = await f.start();
      await seed(f.db, (q) => {
        const { workspaceUser, workspaceMember } = q.t;
        if (scenario === "no-github")
          return q.orm
            .update(workspaceUser)
            .set({ linearUserId: "ada-linear", githubId: null, email: "ada@example.invalid" })
            .where(eq(workspaceUser.id, STARTER));
        if (scenario === "private-address")
          return q.orm
            .update(workspaceUser)
            .set({ email: "ada@example.invalid" })
            .where(eq(workspaceUser.id, STARTER));
        if (scenario === "other-account")
          return q.orm
            .update(workspaceUser)
            .set({ email: "8+ada@users.noreply.github.com" })
            .where(eq(workspaceUser.id, STARTER));
        return q.orm
          .update(workspaceMember)
          .set({ active: 0 })
          .where(eq(workspaceMember.userId, STARTER));
      });
      const credit = await delegatorCommitCredit(f.db, itemId);
      expect(credit).toBeNull();
      expect(commitPolicyMessage("Sort widgets", { bot: BOT, credit })).toBe("Sort widgets\n");
    } finally {
      await f.close();
    }
  });
