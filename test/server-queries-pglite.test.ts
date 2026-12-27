import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  claimFindingGroupActionSteps,
  closeFindingGroupSteps,
  distinctWorkspaceRepositoriesSteps,
  enabledRunnerIdsSteps,
  findingHasGroupActionSteps,
  firstWorkspaceIdSteps,
  listWorkspaceIdsSteps,
  oldestWorkspaceNameSteps,
  openDelegationWorkspaceIdSteps,
  recordWakeSteps,
  releaseFindingGroupActionSteps,
  runnerAgentReadinessSteps,
  runnerNameAndOwnerSteps,
  workspaceOrganizationIdsSteps,
  type Db,
  type Q,
} from "../src/db";
import {
  describePglite,
  insertWorkItemSteps,
  json,
  seed,
  withoutForeignKeys,
} from "./pglite-fixtures";

function workspaces(db: Db) {
  return seed(
    db,
    (q) =>
      q.orm.insert(q.t.workspace).values({
        id: "w2",
        linearOrganizationId: "org-2",
        name: "Second",
        createdAt: 1,
      }),
    (q) =>
      q.orm.insert(q.t.workspace).values({
        id: "w1",
        linearOrganizationId: "org-1",
        name: "First",
        createdAt: 2,
      }),
  );
}

function* itemSteps(q: Q, id: string, delegationId: string, sessionKey: string, state = "queued") {
  yield* insertWorkItemSteps(q, id);
  yield* q.exec(
    q.orm
      .update(q.t.workItem)
      .set({ delegationId, sessionKey, state })
      .where(eq(q.t.workItem.id, id)),
  );
}

describePglite((open) => {
  test("workspace reads", async () => {
    const { db, close } = await open();
    try {
      await withoutForeignKeys(db);
      expect(await db.run((q) => firstWorkspaceIdSteps(q))).toBeNull();
      expect(await db.run((q) => oldestWorkspaceNameSteps(q))).toBeNull();
      await workspaces(db);
      expect(await db.run((q) => firstWorkspaceIdSteps(q))).toBe("w1");
      expect(await db.run((q) => oldestWorkspaceNameSteps(q))).toBe("Second");
      expect(await db.run((q) => workspaceOrganizationIdsSteps(q, 1))).toEqual(["org-1"]);
      expect((await db.run((q) => listWorkspaceIdsSteps(q))).sort()).toEqual(["w1", "w2"]);
      await db.run((q) => itemSteps(q, "open", "d1", "s1"));
      await db.run((q) => itemSteps(q, "done", "d2", "s2", "merged"));
      expect(await db.run((q) => openDelegationWorkspaceIdSteps(q, "org-1", "d1"))).toBe("w1");
      expect(await db.run((q) => openDelegationWorkspaceIdSteps(q, "org-1", "d2"))).toBeNull();
      expect(await db.run((q) => openDelegationWorkspaceIdSteps(q, "org-3", "d1"))).toBeNull();
    } finally {
      await close();
    }
  });

  test("repository and runner reads", async () => {
    const { db, close } = await open();
    try {
      await withoutForeignKeys(db);
      const mapping = (workspaceId: string, repository: string, teamId: string) => (q: Q) =>
        q.orm.insert(q.t.workspaceRepository).values({ workspaceId, repository, teamId });
      await seed(
        db,
        mapping("w1", "acme/b", "t1"),
        mapping("w1", "acme/a", "t2"),
        mapping("w2", "acme/b", "t1"),
      );
      expect(await db.run((q) => distinctWorkspaceRepositoriesSteps(q))).toEqual([
        "acme/a",
        "acme/b",
      ]);
      const runner =
        (id: string, name: string, status = "active") =>
        (q: Q) =>
          q.orm
            .insert(q.t.runner)
            .values({ id, workspaceId: "w1", ownerUserId: "ada", name, status, createdAt: 0 });
      await seed(
        db,
        runner("r1", "beta"),
        runner("r2", "alpha"),
        runner("r3", "gamma"),
        runner("r4", "paused", "paused"),
        (q) =>
          q.orm.insert(q.t.runner).values({
            id: "r5",
            workspaceId: "w1",
            ownerUserId: "ada",
            name: "revoked",
            status: "active",
            revokedAt: 1,
            createdAt: 0,
          }),
        (q) =>
          q.orm
            .insert(q.t.workspaceUser)
            .values({ id: "ada", githubId: 1, name: "Ada", email: "a@x" }),
        (q) => q.orm.insert(q.t.runnerAgentPolicy).values({ runnerId: "r1", agent: "codex" }),
        (q) =>
          q.orm.insert(q.t.agentAccount).values([
            {
              id: "a1",
              workspaceId: "w1",
              agent: "codex",
              label: "on",
              createdAt: 0,
              updatedAt: 0,
            },
            {
              id: "a3",
              workspaceId: "w1",
              agent: "codex",
              label: "off",
              enabled: 0,
              createdAt: 0,
              updatedAt: 0,
            },
          ]),
        (q) =>
          q.orm.insert(q.t.agentAccountBinding).values(
            [
              ["b1", "a1", "r1"],
              ["b3", "a3", "r3"],
            ].map(([id, accountId, runnerId]) => ({
              id: id!,
              workspaceId: "w1",
              accountId: accountId!,
              agent: "codex",
              runnerId: runnerId!,
              quotaScope: "account",
              createdAt: 0,
            })),
          ),
      );
      expect(await db.run((q) => runnerNameAndOwnerSteps(q, "r1"))).toEqual({
        name: "beta",
        ownerName: "Ada",
      });
      expect(await db.run((q) => runnerNameAndOwnerSteps(q, "none"))).toBeNull();
      const enabled = await db.run((q) => enabledRunnerIdsSteps(q));
      expect(enabled.map((row) => row.id).sort()).toEqual(["r1", "r2", "r3"]);
      expect(await db.run((q) => runnerAgentReadinessSteps(q, "codex"))).toEqual([
        { name: "alpha", ready: false },
        { name: "beta", ready: true },
        { name: "gamma", ready: false },
      ]);
    } finally {
      await close();
    }
  });

  test("a finding group action is claimed, released and closed", async () => {
    const { db, close } = await open();
    try {
      await withoutForeignKeys(db);
      await seed(db, (q) =>
        q.orm.insert(q.t.findingGroup).values({
          id: "g",
          workspaceId: "w1",
          repository: "acme/a",
          teamId: "t",
          title: "Group",
          summary: "s",
          scope: "x",
          memberIds: json(db, [1]),
          createdAt: 0,
          runId: "run",
        }),
      );
      expect(await db.run((q) => findingHasGroupActionSteps(q, "w1", 2))).toBe(false);
      expect(await db.run((q) => claimFindingGroupActionSteps(q, "g", "file", [2, 3]))).toBe(1);
      expect(await db.run((q) => findingHasGroupActionSteps(q, "w1", 2))).toBe(true);
      expect(await db.run((q) => findingHasGroupActionSteps(q, "w1", 1))).toBe(false);
      expect(await db.run((q) => findingHasGroupActionSteps(q, "w2", 2))).toBe(false);
      expect(await db.run((q) => claimFindingGroupActionSteps(q, "g", "dismiss", [2]))).toBe(0);
      expect(await db.run((q) => claimFindingGroupActionSteps(q, "g", "file", [2]))).toBe(1);
      await db.run((q) => releaseFindingGroupActionSteps(q, "g", "dismiss"));
      expect(await db.run((q) => findingHasGroupActionSteps(q, "w1", 2))).toBe(true);
      await db.run((q) => releaseFindingGroupActionSteps(q, "g", "file"));
      expect(await db.run((q) => findingHasGroupActionSteps(q, "w1", 2))).toBe(false);
      await db.run((q) =>
        closeFindingGroupSteps(q, {
          id: "g",
          status: "filed",
          reason: null,
          by: "Ada",
          now: 7,
          filedIssue: "PAS-1",
        }),
      );
      const row = await db.run((q) =>
        q.one(
          q.orm
            .select({
              status: q.t.findingGroup.status,
              by: q.t.findingGroup.statusBy,
              at: q.t.findingGroup.statusAt,
              issue: q.t.findingGroup.filedIssue,
            })
            .from(q.t.findingGroup),
        ),
      );
      expect(row).toEqual({ status: "filed", by: "Ada", at: 7, issue: "PAS-1" });
      expect(await db.run((q) => claimFindingGroupActionSteps(q, "g", "file", [2]))).toBe(0);
    } finally {
      await close();
    }
  });

  test("a wake is recorded once per starting wall clock", async () => {
    const { db, close } = await open();
    try {
      const wake = { fromWall: 10, toWall: 20, sleptMs: 10, now: 21 };
      expect(await db.run((q) => recordWakeSteps(q, wake))).toBe(true);
      expect(await db.run((q) => recordWakeSteps(q, { ...wake, toWall: 30 }))).toBe(false);
    } finally {
      await close();
    }
  });
});
