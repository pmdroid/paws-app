import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { createDeployLagCheck, runningDeployIncludes } from "../src/alerts";
import {
  bindLinearSessionTask,
  recordLinearInstallation,
  registerInstance,
  saveTaskMode,
  stopInstance,
  type Db,
} from "../src/db";
import {
  blockingIssuesSteps,
  intakeDelegatedIssue,
  readyItemsSteps,
  syncItemDependencies,
} from "../src/intake";
import { createFakeTracker, createFakeLinearIssueLifecycle } from "../src/linear";
import { createFakeRunnerReleases } from "../packages/plugin-github/src/github";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";

function setItem(
  db: Db,
  id: string,
  set: { state?: string; createdAt?: number; cancelRequested?: number },
): Promise<void> {
  return seed(db, (q) => q.orm.update(q.t.workItem).set(set).where(eq(q.t.workItem.id, id)));
}

function recordMerge(db: Db, itemId: string, pullNumber: number, sha: string, at: number) {
  return seed(db, (q) =>
    q.orm.insert(q.t.remoteMergeFact).values({
      itemId,
      repositoryOwner: "owner",
      repositoryName: "repo",
      pullNumber,
      mergeSha: sha,
      confirmedAt: at,
    }),
  );
}

async function fixture() {
  const { db, close } = await tempStore();
  const tracker = createFakeTracker([
    {
      linearIssueId: "parent",
      identifier: "DEP-1",
      title: "Parent",
      description: null,
      subIssues: [{ linearIssueId: "b", identifier: "DEP-2", title: "Dependent" }],
    },
  ]);
  const lifecycle = createFakeLinearIssueLifecycle({
    id: "a",
    teamId: "team",
    stateType: "completed",
    assigneeId: null,
    delegateId: null,
  });
  tracker.deps.set("parent", [{ blockerLinearIssueId: "a", blockedLinearIssueId: "b" }]);
  const intake = await intakeDelegatedIssue(db, tracker, {
    linearIssueId: "parent",
    now: 1000,
  });
  if (!intake.ok) throw new Error("Intake failed");
  await seed(
    db,
    (q) =>
      q.orm.insert(q.t.workspace).values({
        id: "workspace",
        linearOrganizationId: "org",
        name: "Workspace",
        createdAt: 1000,
      }),
    (q) =>
      q.orm.insert(q.t.workspaceUser).values({
        id: "person",
        linearUserId: "linear-person",
        name: "Person",
        email: "person@example.test",
      }),
    (q) =>
      q.orm.insert(q.t.workspaceMember).values({
        workspaceId: "workspace",
        userId: "person",
        role: "member",
        source: "linear",
        active: 1,
        checkedAt: 1000,
      }),
    (q) =>
      q.orm
        .insert(q.t.workspaceUserTeam)
        .values({ workspaceId: "workspace", userId: "person", teamId: "team" }),
    (q) =>
      q.orm
        .insert(q.t.workspaceRepository)
        .values({ workspaceId: "workspace", repository: "owner/repo", teamId: "team" }),
  );
  await recordLinearInstallation(db, {
    organizationId: "org",
    oauthClientId: "client",
    appUserId: "app",
    sessionId: "session",
    teamId: "team",
    observedAtMs: 1000,
  });
  await bindLinearSessionTask(db, "session", intake.delegation.id, {
    actorId: "linear-person",
  });
  const itemId = intake.items[0]!.id;
  const target = { workspaceId: "workspace", itemId };
  const releases = createFakeRunnerReleases();
  const refresh = async (extra: Partial<Parameters<typeof syncItemDependencies>[1]> = {}) =>
    syncItemDependencies(db, {
      ...target,
      expectedGeneration: (await db.run((q) => readyItemsSteps(q, target))).generation,
      tracker,
      lifecycle,
      releases: releases.lookup,
      ...extra,
    });
  return {
    db,
    close,
    target,
    tracker,
    lifecycle,
    releases,
    refresh,
    ready: async () =>
      (await db.run((q) => readyItemsSteps(q, target))).readyItemIds.includes(itemId),
  };
}

test("an outside blocker completed in Linear releases the item", async () => {
  const f = await fixture();
  try {
    f.lifecycle.issue.stateType = "started";
    await f.refresh();
    expect(await f.ready()).toBe(false);
    f.lifecycle.issue.stateType = "completed";
    await f.refresh();
    expect(await f.ready()).toBe(true);
  } finally {
    await f.close();
  }
});

test("an outside blocker canceled in Linear releases the item; an open one holds it", async () => {
  const f = await fixture();
  try {
    f.lifecycle.issue.stateType = "started";
    await f.refresh();
    expect(await f.ready()).toBe(false);
    f.lifecycle.issue.stateType = "canceled";
    await f.refresh();
    expect(await f.ready()).toBe(true);
  } finally {
    await f.close();
  }
});

test("Managed blockers in another delegation require canonical delivery", async () => {
  const f = await fixture();
  try {
    f.tracker.epics.set("a", {
      linearIssueId: "a",
      identifier: "DEP-3",
      title: "Code blocker",
      description: null,
      subIssues: [],
    });
    const intake = await intakeDelegatedIssue(f.db, f.tracker, {
      linearIssueId: "a",
      now: 2000,
    });
    if (!intake.ok) throw new Error("Intake failed");
    await recordLinearInstallation(f.db, {
      organizationId: "org",
      oauthClientId: "client",
      appUserId: "app",
      sessionId: "other-session",
      teamId: "team",
      observedAtMs: 2000,
    });
    await bindLinearSessionTask(f.db, "other-session", intake.delegation.id, {
      actorId: "linear-person",
    });
    const item = intake.items[0]!;
    await saveTaskMode(f.db, item.id, "code");
    f.lifecycle.issue.stateType = "started";
    await f.refresh();
    expect(await f.ready()).toBe(false);
    await setItem(f.db, item.id, { state: "completed" });
    expect(await f.ready()).toBe(false);
    await setItem(f.db, item.id, { state: "merged" });
    expect(await f.ready()).toBe(false);
    await recordMerge(f.db, item.id, 12, "b".repeat(40), 2000);
    expect(await f.ready()).toBe(true);
    await setItem(f.db, item.id, { cancelRequested: 1 });
    expect(await f.ready()).toBe(false);
  } finally {
    await f.close();
  }
});

async function managedBlocker(f: Awaited<ReturnType<typeof fixture>>) {
  f.tracker.epics.set("a", {
    linearIssueId: "a",
    identifier: "DEP-3",
    title: "Code blocker",
    description: null,
    subIssues: [],
  });
  const intake = await intakeDelegatedIssue(f.db, f.tracker, { linearIssueId: "a", now: 2000 });
  if (!intake.ok) throw new Error("Intake failed");
  await recordLinearInstallation(f.db, {
    organizationId: "org",
    oauthClientId: "client",
    appUserId: "app",
    sessionId: "other-session",
    teamId: "team",
    observedAtMs: 2000,
  });
  await bindLinearSessionTask(f.db, "other-session", intake.delegation.id, {
    actorId: "linear-person",
  });
  return intake.items[0]!;
}

const held = (f: Awaited<ReturnType<typeof fixture>>) =>
  f.db.run((q) => blockingIssuesSteps(q, f.target.itemId));

test("A managed code blocker completed without a change releases its dependent once Linear is Done", async () => {
  const f = await fixture();
  try {
    const item = await managedBlocker(f);
    await saveTaskMode(f.db, item.id, "code");
    await setItem(f.db, item.id, { state: "completed" });
    f.lifecycle.issue.stateType = "started";
    await f.refresh();
    expect(await f.ready()).toBe(false);
    expect(await held(f)).toEqual(["a"]);
    f.lifecycle.issue.stateType = "completed";
    await f.refresh();
    expect(await f.ready()).toBe(true);
    expect(await held(f)).toEqual([]);
    for (const state of ["failed", "manual", "running", "cancelled"]) {
      await setItem(f.db, item.id, { state });
      expect(await f.ready()).toBe(state === "cancelled");
    }
    await setItem(f.db, item.id, { state: "completed", cancelRequested: 1 });
    expect(await f.ready()).toBe(false);
  } finally {
    await f.close();
  }
});

test("A managed response blocker completed in Paws releases its dependent whatever Linear says", async () => {
  const f = await fixture();
  try {
    const item = await managedBlocker(f);
    await saveTaskMode(f.db, item.id, "answer");
    await setItem(f.db, item.id, { state: "completed" });
    f.lifecycle.issue.stateType = "started";
    await f.refresh();
    expect(await f.ready()).toBe(true);
  } finally {
    await f.close();
  }
});

test("A blocker whose Paws tasks were all cancelled follows its Linear state", async () => {
  const f = await fixture();
  try {
    f.tracker.epics.set("a", {
      linearIssueId: "a",
      identifier: "DEP-3",
      title: "Code blocker",
      description: null,
      subIssues: [],
    });
    const intake = await intakeDelegatedIssue(f.db, f.tracker, {
      linearIssueId: "a",
      now: 2000,
    });
    if (!intake.ok) throw new Error("Intake failed");
    await recordLinearInstallation(f.db, {
      organizationId: "org",
      oauthClientId: "client",
      appUserId: "app",
      sessionId: "other-session",
      teamId: "team",
      observedAtMs: 2000,
    });
    await bindLinearSessionTask(f.db, "other-session", intake.delegation.id, {
      actorId: "linear-person",
    });
    await setItem(f.db, intake.items[0]!.id, { state: "cancelled" });
    await f.refresh();
    expect(await f.ready()).toBe(true);
    f.lifecycle.issue.stateType = "started";
    await f.refresh();
    expect(await f.ready()).toBe(false);
  } finally {
    await f.close();
  }
});

test("Re-delegated managed blockers follow the latest active item", async () => {
  const f = await fixture();
  try {
    f.tracker.epics.set("a", {
      linearIssueId: "a",
      identifier: "DEP-3",
      title: "Code blocker",
      description: null,
      subIssues: [],
    });
    const intake = await intakeDelegatedIssue(f.db, f.tracker, {
      linearIssueId: "a",
      now: 2000,
    });
    if (!intake.ok) throw new Error("Intake failed");
    await recordLinearInstallation(f.db, {
      organizationId: "org",
      oauthClientId: "client",
      appUserId: "app",
      sessionId: "other-session",
      teamId: "team",
      observedAtMs: 2000,
    });
    await bindLinearSessionTask(f.db, "other-session", intake.delegation.id, {
      actorId: "linear-person",
    });
    const newer = intake.items[0]!;
    await setItem(f.db, newer.id, { state: "merged", createdAt: 3000 });
    await recordMerge(f.db, newer.id, 12, "b".repeat(40), 3000);
    await seed(f.db, (q) =>
      q.orm.insert(q.t.workItem).values({
        id: "older-blocker",
        delegationId: intake.delegation.id,
        linearIssueId: "a",
        linearIdentifier: "DEP-3",
        title: "Code blocker",
        state: "cancelled",
        branchName: "paws/dep-3-older",
        position: 0,
        createdAt: 1000,
        taskKey: "initial:a:item:a:reappearance:1",
        sessionKey: "other-session",
      }),
    );
    await f.refresh();
    expect(await f.ready()).toBe(true);
    await setItem(f.db, newer.id, { state: "running" });
    await setItem(f.db, "older-blocker", { state: "merged" });
    await recordMerge(f.db, "older-blocker", 11, "c".repeat(40), 1000);
    expect(await f.ready()).toBe(false);
    await setItem(f.db, newer.id, { cancelRequested: 1 });
    expect(await f.ready()).toBe(true);
  } finally {
    await f.close();
  }
});

test("Linear blocker links require complete attachment pagination and exact issue identity", async () => {
  const { createLinearTracker } = await import("../src/linear");
  let page = 0;
  let wrong = false;
  const tracker = createLinearTracker({
    async query() {
      page++;
      return {
        issue: {
          id: wrong ? "another" : "a",
          attachments: {
            nodes: [
              {
                id: `attachment-${page}`,
                url:
                  page === 1
                    ? "https://example.test/notes"
                    : "https://github.com/owner/repo/pull/12",
              },
            ],
            pageInfo: { hasNextPage: page === 1, endCursor: page === 1 ? "cursor" : null },
          },
        },
      };
    },
  });
  expect(await tracker.listIssuePullRequests!("a")).toEqual([
    { repository: "owner/repo", pullRequestNumber: 12 },
  ]);
  expect(page).toBe(2);
  wrong = true;
  await expect(tracker.listIssuePullRequests!("a")).rejects.toThrow("another blocker");
});

async function releaseBlocker(f: Awaited<ReturnType<typeof fixture>>, label: string) {
  Object.assign(f.lifecycle.issue, { identifier: "DEP-3", labels: [label] });
  f.tracker.epics.set("a", {
    ...{ linearIssueId: "a", identifier: "DEP-3", title: "Runner half" },
    ...{ description: null, subIssues: [] },
  });
  const intake = await intakeDelegatedIssue(f.db, f.tracker, { linearIssueId: "a", now: 2000 });
  if (!intake.ok) throw new Error("Intake failed");
  await recordLinearInstallation(f.db, {
    organizationId: "org",
    oauthClientId: "client",
    appUserId: "app",
    sessionId: "other-session",
    teamId: "team",
    observedAtMs: 2000,
  });
  await bindLinearSessionTask(f.db, "other-session", intake.delegation.id, {
    actorId: "linear-person",
  });
  const blocker = intake.items[0]!.id;
  await saveTaskMode(f.db, blocker, "code");
  const repository = { owner: "owner", repo: "repo", remoteUrl: "https://github.com/owner/repo" };
  const runner = { workspaceId: "workspace", ownerUserId: "person", name: "r", status: "active" };
  await seed(
    f.db,
    (q) =>
      q.orm.insert(q.t.repositoryCatalog).values({
        ...{ repository: "owner/repo", ...repository },
        ...{ defaultBranch: "main", refreshedAt: 1 },
      }),
    (q) =>
      q.orm
        .insert(q.t.workItemRepository)
        .values({ itemId: blocker, ...repository, repo: "runner" }),
    (q) =>
      q.orm
        .insert(q.t.runner)
        .values({ isolation: "issue_vm", id: "runner", ...runner, createdAt: Date.now() }),
  );
  await setItem(f.db, blocker, { state: "merged" });
  await recordMerge(f.db, blocker, 12, "c".repeat(40), 2000);
}

function runnerOn(db: Db, runnerVersion: string) {
  return seed(
    db,
    (q) => q.orm.update(q.t.runner).set({ lastSeenAt: Date.now() }),
    (q) =>
      q.orm
        .insert(q.t.runnerHostStatus)
        .values({ runnerId: "runner", runnerVersion, reportedAt: Date.now() })
        .onConflictDoUpdate({ target: q.t.runnerHostStatus.runnerId, set: { runnerVersion } }),
  );
}

test("A 'needs runner release' blocker holds its dependent until a runner runs the release", async () => {
  const f = await fixture();
  try {
    await releaseBlocker(f, "Needs runner release");
    await runnerOn(f.db, "0.1.109");
    await f.refresh();
    expect(await f.ready()).toBe(false);
    expect(await f.db.run((q) => blockingIssuesSteps(q, f.target.itemId))).toEqual([
      "waiting for a runner release with DEP-3",
    ]);
    expect(f.releases.calls).toEqual([{ repository: "owner/runner", mergeSha: "c".repeat(40) }]);
    f.releases.releases.set("c".repeat(40), "v0.1.110");
    await f.refresh();
    expect(await f.ready()).toBe(false);
    await runnerOn(f.db, "0.1.110");
    expect(await f.ready()).toBe(true);
    await seed(f.db, (q) => q.orm.update(q.t.runner).set({ lastSeenAt: 0 }));
    expect(await f.ready()).toBe(false);
    await runnerOn(f.db, "0.1.109");
    expect(await f.ready()).toBe(false);
    await runnerOn(f.db, "0.1.111");
    expect(await f.ready()).toBe(true);
  } finally {
    await f.close();
  }
});

test("A merged blocker without the release label releases its dependent", async () => {
  const f = await fixture();
  try {
    await releaseBlocker(f, "bug");
    await f.refresh();
    expect(await f.ready()).toBe(true);
    expect(f.releases.calls).toEqual([]);
  } finally {
    await f.close();
  }
});

test("A 'needs deploy' blocker holds its dependent until the running Paws contains the merge", async () => {
  const f = await fixture();
  try {
    await releaseBlocker(f, "Needs deploy");
    const contains = new Set<string>();
    const check = createDeployLagCheck(f.db, {
      name: "owner/repo",
      defaultBranch: async () => "main",
      missing: async () => null,
      contains: async (base, sha) => contains.has(`${base}:${sha}`),
      latestRelease: async () => null,
    });
    const deployed = (sha: string) => runningDeployIncludes(check, sha);
    const register = (version: string) =>
      registerInstance(f.db, { role: "all", host: "h", version, now: Date.now() });
    const old = await register("git:old");
    contains.add(`new:${"c".repeat(40)}`);
    await f.refresh({ deployed });
    expect(await f.ready()).toBe(false);
    expect(await f.db.run((q) => blockingIssuesSteps(q, f.target.itemId))).toEqual([
      "waiting for the DEP-3 fix to be deployed",
    ]);
    await stopInstance(f.db, old.id, Date.now());
    await register("git:new");
    await f.refresh({ deployed });
    expect(await f.ready()).toBe(true);
  } finally {
    await f.close();
  }
});

test("A 'needs deploy' blocker holds when the source repository is unknown", async () => {
  const f = await fixture();
  try {
    await releaseBlocker(f, "needs deploy");
    await registerInstance(f.db, { role: "all", host: "h", version: "git:new", now: Date.now() });
    const check = createDeployLagCheck(f.db, null);
    await f.refresh({ deployed: (sha) => runningDeployIncludes(check, sha) });
    expect(await f.ready()).toBe(false);
    expect(await f.db.run((q) => blockingIssuesSteps(q, f.target.itemId))).toEqual([
      "waiting for the DEP-3 fix to be deployed; the deploy can't be checked: the running checkout has no GitHub origin remote",
    ]);
  } finally {
    await f.close();
  }
});
