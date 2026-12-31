import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  distinctWorkspaceRepositoriesSteps,
  enabledRunnerIdsSteps,
  firstWorkspaceIdSteps,
  listWorkspaceIdsSteps,
  oldestWorkspaceNameSteps,
  recordWakeSteps,
  runnerNameAndOwnerSteps,
  workspaceOrganizationIdsSteps,
  type Db,
  type Q,
} from "../src/db";
import { describePglite, insertWorkItemSteps, seed, withoutForeignKeys } from "./pglite-fixtures";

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
