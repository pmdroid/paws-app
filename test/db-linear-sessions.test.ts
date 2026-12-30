import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { JOB_KIND } from "../src/core";
import {
  advanceLinearSessionGenerationSteps,
  applyLinearTurnsSteps,
  delegatedLinearUserIdSteps,
  ensureLinearSessionSteps,
  getLinearSessionGenerationSteps,
  getLinearSessionSteps,
  linearSessionClientIdSteps,
  listAppliedTurnsForItemSteps,
  listPendingLinearTurnsSteps,
  releaseIdleSessionItemSteps,
  workItemForSessionSteps,
  type Db,
  type Q,
} from "../src/db";
import { describePglite, insertWorkItemSteps, seed, type PgliteTestDb } from "./pglite-fixtures";

function* setItem(q: Q, id: string, values: Partial<Q["t"]["workItem"]["$inferInsert"]>) {
  yield* q.exec(q.orm.update(q.t.workItem).set(values).where(eq(q.t.workItem.id, id)));
}

function turn(eventKey: string, createdAtMs: number) {
  return {
    eventKey,
    activityId: `activity-${eventKey}`,
    sessionId: "session",
    body: `body ${eventKey}`,
    payload: { eventKey },
    createdAtMs,
    receivedAt: 1,
  };
}

describePglite((open) => {
  async function withDb(body: (db: Db) => Promise<void>) {
    const opened: PgliteTestDb = await open();
    try {
      await body(opened.db);
    } finally {
      await opened.close();
    }
  }

  test("a session keeps its first owners and its linked delegation", () =>
    withDb(async (db) => {
      expect(await db.run((q) => getLinearSessionSteps(q, "session"))).toBeNull();
      await db.transaction((q) =>
        ensureLinearSessionSteps(q, {
          sessionId: "session",
          creatorId: "creator",
          now: 5,
        }),
      );
      const session = await db.transaction((q) =>
        ensureLinearSessionSteps(q, {
          sessionId: "session",
          issueId: "issue",
          appUserId: "app",
        }),
      );
      expect(session).toEqual({
        sessionId: "session",
        issueId: "issue",
        organizationId: null,
        appUserId: "app",
        creatorId: "creator",
        delegationId: null,
        activeItemId: null,
        generation: 0,
        stoppedAt: null,
      });
      await expect(
        db.transaction((q) =>
          ensureLinearSessionSteps(q, {
            sessionId: "session",
            creatorId: "other",
          }),
        ),
      ).rejects.toThrow("Linear session creatorId ownership changed");
      expect(await db.run((q) => getLinearSessionGenerationSteps(q, "session"))).toBe(0);
      expect(await db.run((q) => getLinearSessionGenerationSteps(q, "missing"))).toBe(0);
    }));

  test("a session finds its item, and the item its delegator", () =>
    withDb(async (db) => {
      await db.transaction(function* (q) {
        yield* insertWorkItemSteps(q, "item");
        yield* q.exec(
          q.orm.insert(q.t.workspaceUser).values({
            id: "user",
            linearUserId: "creator",
            name: "Ada",
            email: "a@example.com",
          }),
        );
        yield* ensureLinearSessionSteps(q, {
          sessionId: "session",
          creatorId: "creator",
        });
        yield* setItem(q, "item", { sessionKey: "session" });
      });
      expect(await db.run((q) => workItemForSessionSteps(q, "session"))).toEqual({
        id: "item",
        delegationId: "delegation-item",
        state: "queued",
      });
      expect(await db.run((q) => delegatedLinearUserIdSteps(q, "item"))).toBe("creator");
      expect(await db.run((q) => delegatedLinearUserIdSteps(q, "missing"))).toBeNull();
      expect((await db.run((q) => getLinearSessionSteps(q, "session")))?.delegationId).toBe(
        "delegation-item",
      );
    }));

  test("saved turns are applied only on their session's item, and kept in order", () =>
    withDb(async (db) => {
      await db.run((q) => insertWorkItemSteps(q, "item"));
      await db.transaction((q) => ensureLinearSessionSteps(q, { sessionId: "session", now: 0 }));
      await seed(db, (q) =>
        q.orm.insert(q.t.linearTurn).values([turn("b", 20), turn("a", 10), turn("c", 30)]),
      );
      const pending = async () =>
        (await db.run((q) => listPendingLinearTurnsSteps(q, "session"))).map((t) => t.eventKey);
      const applied = () => db.run((q) => listAppliedTurnsForItemSteps(q, "item"));
      expect(await pending()).toEqual(["a", "b", "c"]);
      const apply = (keys: string[]) =>
        db.transaction((q) => applyLinearTurnsSteps(q, "session", keys, "item"));
      await expect(apply(["a"])).rejects.toThrow("Linear turn route is no longer active");
      await db.run((q) => setItem(q, "item", { sessionKey: "session" }));
      await apply(["b"]);
      await apply(["a"]);
      expect((await applied()).map((t) => t.eventKey)).toEqual(["a", "b"]);
      expect(JSON.parse((await applied())[0]!.payload)).toEqual({ eventKey: "a" });
      expect(await db.run((q) => listAppliedTurnsForItemSteps(q, "other"))).toEqual([]);
      expect(await pending()).toEqual(["c"]);
    }));

  test("a new generation rolls back with its transaction, and a stop cancels earlier pending turns", () =>
    withDb(async (db) => {
      const advance = (options: { stop?: boolean; now: number }) =>
        db.transaction((q) => advanceLinearSessionGenerationSteps(q, "session", options));
      const session = () => db.run((q) => getLinearSessionSteps(q, "session"));
      expect(await advance({ now: 1 })).toBe(1);
      await expect(
        db.transaction(function* (q) {
          yield* advanceLinearSessionGenerationSteps(q, "session", { now: 2 });
          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      expect((await session())?.generation).toBe(1);
      await seed(db, (q) =>
        q.orm.insert(q.t.linearTurn).values([turn("early", 10), turn("late", 30)]),
      );
      expect(await advance({ stop: true, now: 20 })).toBe(2);
      expect(await session()).toMatchObject({ generation: 2, stoppedAt: 20 });
      expect(
        (await db.run((q) => listPendingLinearTurnsSteps(q, "session"))).map((t) => t.eventKey),
      ).toEqual(["late"]);
      expect(await advance({ now: 40 })).toBe(3);
      expect((await session())?.stoppedAt).toBeNull();
    }));

  test("an idle session item is released only without live runs or jobs", () =>
    withDb(async (db) => {
      await db.transaction(function* (q) {
        yield* insertWorkItemSteps(q, "item");
        yield* ensureLinearSessionSteps(q, { sessionId: "session" });
        yield* q.exec(q.orm.update(q.t.linearSession).set({ activeItemId: "item" }));
        yield* q.exec(
          q.orm.insert(q.t.job).values({
            queue: JOB_KIND.start,
            payload: { itemId: "item" },
            runAt: 0,
            status: "running",
            createdAt: 0,
            lockedUntil: 100,
          }),
        );
      });
      const active = async () =>
        (await db.run((q) => getLinearSessionSteps(q, "session")))?.activeItemId;
      await db.run((q) => releaseIdleSessionItemSteps(q, "item", 50));
      expect(await active()).toBe("item");
      await db.run((q) => releaseIdleSessionItemSteps(q, "item", 100));
      expect(await active()).toBeNull();
    }));

  test("a session reports its OAuth client", () =>
    withDb(async (db) => {
      await seed(db, (q) =>
        q.orm
          .insert(q.t.linearSession)
          .values({ sessionId: "session", oauthClientId: "client", createdAt: 0 }),
      );
      expect(await db.run((q) => linearSessionClientIdSteps(q, "session"))).toBe("client");
      expect(await db.run((q) => linearSessionClientIdSteps(q, "missing"))).toBeNull();
    }));
});
