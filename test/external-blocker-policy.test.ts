import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { createFakeRunnerReleases } from "../packages/plugin-github/src/github";
import { createDeployLagCheck, runningDeployIncludes } from "../src/alerts";
import { registerInstance, stopInstance, type Db } from "../src/db";
import {
  blockingIssuesSteps,
  checkBlockerHolds,
  itemReadiness,
  stoppedBlockersSteps,
} from "../src/intake";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import {
  startTestWork,
  TEST_STARTER,
  TEST_WORKSPACE,
  testIssue,
  type TestIssue,
} from "./start-work";
import type { WorkItemState } from "../src/core";

const SHA = "c".repeat(40);
const BLOCKER = testIssue("DEP-3", { id: "a", title: "Code blocker" });
const DEPENDENT = testIssue("DEP-2", { id: "b", title: "Dependent", blockedBy: ["a"] });

function setItem(
  db: Db,
  id: string,
  set: {
    state?: WorkItemState;
    createdAt?: number;
    cancelRequested?: number;
    issueExternalId?: string;
  },
): Promise<void> {
  return seed(db, (q) => q.orm.update(q.t.workItem).set(set).where(eq(q.t.workItem.id, id)));
}

function recordMerge(db: Db, itemId: string, pullNumber: number, sha: string, at: number) {
  return seed(db, (q) =>
    q.orm.insert(q.t.remoteMergeFact).values({
      itemId,
      repositoryOwner: "owner",
      repositoryName: "runner",
      pullNumber,
      mergeSha: sha,
      confirmedAt: at,
    }),
  );
}

async function fixture() {
  const { db, close } = await tempStore();
  const dependent = await startTestWork(db, DEPENDENT);
  return {
    db,
    close,
    dependent,
    start: (issue: Partial<TestIssue> = {}) => startTestWork(db, { ...BLOCKER, ...issue }),
    ready: async () => (await itemReadiness(db, dependent.id, "start")) === null,
    held: () => db.run((q) => blockingIssuesSteps(q, dependent.id)),
  };
}

test("an open blocker that Paws doesn't work on holds its dependent", async () => {
  const f = await fixture();
  try {
    expect(await f.ready()).toBe(false);
    expect(await f.held()).toEqual(["a"]);
    await f.start({ id: "unrelated", identifier: "DEP-9" });
    expect(await f.ready()).toBe(false);
  } finally {
    await f.close();
  }
});

test("a blocker started in Paws releases its dependent only with a confirmed merge", async () => {
  const f = await fixture();
  try {
    const blocker = await f.start();
    expect(await f.ready()).toBe(false);
    expect(await f.held()).toEqual(["DEP-3"]);
    await setItem(f.db, blocker.id, { state: "completed" });
    expect(await f.ready()).toBe(false);
    await setItem(f.db, blocker.id, { state: "merged" });
    expect(await f.ready()).toBe(false);
    await recordMerge(f.db, blocker.id, 12, SHA, 2000);
    expect(await f.ready()).toBe(true);
    expect(await f.held()).toEqual([]);
    for (const state of ["failed", "manual", "running", "cancelled"] as const) {
      await setItem(f.db, blocker.id, { state });
      expect(await f.ready()).toBe(false);
    }
    await setItem(f.db, blocker.id, { state: "merged", cancelRequested: 1 });
    expect(await f.ready()).toBe(false);
  } finally {
    await f.close();
  }
});

test("a new confirmed merge supersedes a cancelled blocker", async () => {
  const f = await fixture();
  try {
    const older = await f.start({ id: "earlier" });
    await setItem(f.db, older.id, { state: "cancelled", createdAt: 1000, issueExternalId: "a" });
    const newer = await f.start();
    await setItem(f.db, newer.id, { state: "merged", createdAt: 3000 });
    await recordMerge(f.db, newer.id, 12, "b".repeat(40), 3000);
    expect(await f.ready()).toBe(true);
  } finally {
    await f.close();
  }
});

test("cancelling a retry cannot release work through an older merge", async () => {
  const f = await fixture();
  try {
    const older = await f.start({ id: "earlier" });
    await setItem(f.db, older.id, { state: "merged", createdAt: 1000, issueExternalId: "a" });
    const newer = await f.start();
    await setItem(f.db, newer.id, { state: "running", createdAt: 3000 });
    await recordMerge(f.db, older.id, 11, SHA, 1000);
    expect(await f.ready()).toBe(false);
    const stopped = () => f.db.run((q) => stoppedBlockersSteps(q, f.dependent.id));
    await setItem(f.db, newer.id, { cancelRequested: 1 });
    expect(await f.ready()).toBe(false);
    expect(await stopped()).toEqual([]);
    await setItem(f.db, newer.id, { state: "cancelled" });
    expect(await f.ready()).toBe(false);
    expect((await stopped()).map((blocker) => blocker.id)).toEqual([newer.id]);
  } finally {
    await f.close();
  }
});

test("Linear blocker links require complete attachment pagination and exact issue identity", async () => {
  const { createLinearTracker } = await import("../packages/plugin-linear/src/linear");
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

async function mergedBlocker(
  f: Awaited<ReturnType<typeof fixture>>,
  hold: "runner_release" | "deploy" | null,
) {
  const blocker = await f.start();
  const at = Date.now();
  await seed(
    f.db,
    (q) =>
      q.orm.update(q.t.workDependency).set({ hold }).where(eq(q.t.workDependency.blockerRef, "a")),
    (q) =>
      q.orm.insert(q.t.runner).values({
        isolation: "issue_vm",
        id: "runner",
        workspaceId: TEST_WORKSPACE,
        ownerUserId: TEST_STARTER,
        name: "r",
        status: "active",
        createdAt: at,
      }),
  );
  await setItem(f.db, blocker.id, { state: "merged" });
  await recordMerge(f.db, blocker.id, 12, SHA, 2000);
}

function runnerOn(db: Db, runnerVersion: string) {
  const at = Date.now();
  return seed(
    db,
    (q) => q.orm.update(q.t.runner).set({ lastSeenAt: at }),
    (q) =>
      q.orm
        .insert(q.t.runnerHostStatus)
        .values({ runnerId: "runner", runnerVersion, reportedAt: at })
        .onConflictDoUpdate({ target: q.t.runnerHostStatus.runnerId, set: { runnerVersion } }),
  );
}

test("a blocker that needs a runner release holds its dependent until a live runner runs it", async () => {
  const f = await fixture();
  try {
    const releases = createFakeRunnerReleases();
    const check = () => checkBlockerHolds(f.db, f.dependent.id, { releases: releases.lookup });
    await mergedBlocker(f, "runner_release");
    await runnerOn(f.db, "0.1.109");
    await check();
    expect(await f.ready()).toBe(false);
    expect(await f.held()).toEqual(["waiting for a runner release with DEP-3"]);
    expect(releases.calls).toEqual([{ repository: "owner/runner", mergeSha: SHA }]);
    releases.releases.set(SHA, "v0.1.110");
    await check();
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

test("a merged blocker without a hold releases its dependent and looks up no release", async () => {
  const f = await fixture();
  try {
    const releases = createFakeRunnerReleases();
    await mergedBlocker(f, null);
    await checkBlockerHolds(f.db, f.dependent.id, { releases: releases.lookup });
    expect(await f.ready()).toBe(true);
    expect(releases.calls).toEqual([]);
  } finally {
    await f.close();
  }
});

test("a blocker that needs a deploy holds its dependent until the running Paws contains the merge", async () => {
  const f = await fixture();
  try {
    await mergedBlocker(f, "deploy");
    const contains = new Set<string>();
    const lag = createDeployLagCheck(f.db, {
      name: "owner/repo",
      defaultBranch: async () => "main",
      missing: async () => null,
      contains: async (base, sha) => contains.has(`${base}:${sha}`),
      latestRelease: async () => null,
    });
    const check = () =>
      checkBlockerHolds(f.db, f.dependent.id, {
        deployed: (sha) => runningDeployIncludes(lag, sha),
      });
    const register = (version: string) =>
      registerInstance(f.db, { role: "all", host: "h", version, now: Date.now() });
    const old = await register("git:old");
    contains.add(`new:${SHA}`);
    await check();
    expect(await f.ready()).toBe(false);
    expect(await f.held()).toEqual(["waiting for the DEP-3 fix to be deployed"]);
    await stopInstance(f.db, old.id, Date.now());
    await register("git:new");
    await check();
    expect(await f.ready()).toBe(true);
  } finally {
    await f.close();
  }
});

test("a blocker that needs a deploy keeps holding when the source repository is unknown", async () => {
  const f = await fixture();
  try {
    await mergedBlocker(f, "deploy");
    await registerInstance(f.db, { role: "all", host: "h", version: "git:new", now: Date.now() });
    const lag = createDeployLagCheck(f.db, null);
    await checkBlockerHolds(f.db, f.dependent.id, {
      deployed: (sha) => runningDeployIncludes(lag, sha),
    });
    expect(await f.ready()).toBe(false);
    expect(await f.held()).toEqual(["waiting for the DEP-3 fix to be deployed"]);
  } finally {
    await f.close();
  }
});
