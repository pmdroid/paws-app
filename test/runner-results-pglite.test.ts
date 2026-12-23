import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { JOB_KIND } from "../src/core";
import {
  insertRunnerFollowUpSteps,
  insertRunnerQuestionAnswerSteps,
  enqueueJob,
  getJob,
  claimSessionMessageSteps,
  getSessionMessageByKey,
  getWorkItem,
  insertSessionMessageOnce,
  insertRunnerResultSteps,
  itemRunnerFollowUpTargetSteps,
  runnerEventPageSteps,
  runnerFollowUpsAfterSteps,
  runnerQuestionAnswersAfterSteps,
  runnerResultForCommandSteps,
  runnerResultMatchesSteps,
  storedRunnerAnswerSteps,
  storedRunnerEventSteps,
  syncSteps,
  unansweredRunnerQuestionsSteps,
  type Db,
} from "../src/db";
import {
  describePglite,
  insertWorkItemSteps,
  json,
  seed,
  withoutForeignKeys,
  type PgliteTestDb,
} from "./pglite-fixtures";
import { createRunnerResults } from "../src/runner-results";
import type { RunnerCommand } from "../src/runner-protocol";
import { seedRunner, seedWork } from "./runner-rows";

const open: PgliteTestDb[] = [];
afterEach(async () => {
  for (const handle of open.splice(0)) await handle.close();
});

async function connected(connect: () => Promise<PgliteTestDb>) {
  const handle = await connect();
  open.push(handle);
  await withoutForeignKeys(handle.db);
  return handle.db;
}

const key = { runId: "run", generation: 1 };

function seedEvent(db: Db, sequence: number, row: { type?: string; keyId?: string } = {}) {
  return seed(db, (q) =>
    q.orm.insert(q.t.runnerEvent).values({
      ...key,
      sequence,
      payload: json(db, { sequence }),
      receivedAt: 0,
      ...row,
    }),
  );
}

describePglite((connect) => {
  test("a run's result is stored once and read back for its command", async () => {
    const db = await connected(connect);
    const payload = JSON.stringify({ commandId: "command", role: "implementer", ok: true });

    expect(await db.run((q) => runnerResultMatchesSteps(q, key, payload))).toBeNull();
    await db.run((q) =>
      insertRunnerResultSteps(q, { ...key, commandId: "command", payload, receivedAt: 5 }),
    );
    expect(await db.run((q) => runnerResultMatchesSteps(q, key, payload))).toBe(true);
    expect(await db.run((q) => runnerResultMatchesSteps(q, key, '{"ok":false}'))).toBe(false);
    const stored = await db.run((q) => runnerResultForCommandSteps(q, key, "command"));
    expect(JSON.parse(stored!)).toEqual(JSON.parse(payload));
    expect(await db.run((q) => runnerResultForCommandSteps(q, key, "other"))).toBeNull();
  });

  test("verification parked for a run is due once that run's result is stored", async () => {
    const db = await connected(connect);
    const parked = (runId: string) =>
      enqueueJob(db, {
        queue: JOB_KIND.reverify,
        payload: { itemId: runId, verificationWaitRunId: runId },
        runAt: 5_000,
        now: 0,
      });
    const waiting = await parked("run");
    const other = await parked("other");
    const payload = JSON.stringify({ commandId: "command" });

    expect(
      await db.run((q) =>
        insertRunnerResultSteps(q, { ...key, commandId: "command", payload, receivedAt: 5 }),
      ),
    ).toBe(true);
    expect((await getJob(db, waiting))?.runAt).toBe(5);
    expect((await getJob(db, other))?.runAt).toBe(5_000);
  });

  test("a run's events, questions and answers page in sequence order", async () => {
    const db = await connected(connect);
    await seedEvent(db, 1, { type: "activity", keyId: "k" });
    await seedEvent(db, 2, { type: "question", keyId: "k" });
    await seedEvent(db, 3, { type: "question" });
    await seedEvent(db, 4, { type: "artifact", keyId: "k" });
    await seedEvent(db, 5, { type: "ci_rerun", keyId: "k" });
    await seed(db, (q) =>
      q.orm.insert(q.t.runnerEvent).values({
        runId: "run",
        generation: 2,
        sequence: 1,
        payload: json(db, {}),
        receivedAt: 0,
        type: "question",
      }),
    );

    const page = await db.run((q) => runnerEventPageSteps(q, key, 1));
    expect(page.map((row) => row.sequence)).toEqual([2, 3, 4, 5]);
    expect(page[0]).toEqual({
      runId: "run",
      generation: 1,
      sequence: 2,
      payload: expect.any(String),
      keyId: "k",
      payloadSha256: null,
    });
    expect(JSON.parse(page[0]!.payload)).toEqual({ sequence: 2 });
    expect((await db.run((q) => storedRunnerEventSteps(q, key, 4)))?.sequence).toBe(4);
    expect(await db.run((q) => storedRunnerEventSteps(q, key, 9))).toBeNull();

    const types = ["question", "artifact", "closeout_policy", "ci_rerun"];
    expect(await db.run((q) => storedRunnerAnswerSteps(q, key, 2))).toBeNull();
    await db.run((q) =>
      insertRunnerQuestionAnswerSteps(q, { ...key, sequence: 2, answer: "yes", createdAt: 1 }),
    );
    await db.run((q) =>
      insertRunnerQuestionAnswerSteps(q, { ...key, sequence: 5, answer: "rerun", createdAt: 1 }),
    );
    expect(await db.run((q) => storedRunnerAnswerSteps(q, key, 2))).toBe("yes");
    const unanswered = await db.run((q) => unansweredRunnerQuestionsSteps(q, key, types));
    expect(unanswered.map((row) => row.sequence)).toEqual([3, 4]);
    expect(await db.run((q) => runnerQuestionAnswersAfterSteps(q, key, 0))).toEqual([
      { sequence: 2, answer: "yes" },
      { sequence: 5, answer: "rerun" },
    ]);
    expect(await db.run((q) => runnerQuestionAnswersAfterSteps(q, key, 2))).toEqual([
      { sequence: 5, answer: "rerun" },
    ]);
  });

  test("a follow-up goes to the item's leased open work and takes the next sequence", async () => {
    const db = await connected(connect);
    await seedRunner(db, "box");
    await seed(db, (q) =>
      q.orm
        .insert(q.t.runnerHostStatus)
        .values({ runnerId: "box", runnerVersion: "0.1.12", reportedAt: 0 }),
    );
    await db.run((q) => insertWorkItemSteps(q, "item"));
    await db.run((q) => insertWorkItemSteps(q, "idle"));
    await db.run((q) =>
      q.exec(
        q.orm.update(q.t.workItem).set({ currentRunId: "run" }).where(eq(q.t.workItem.id, "item")),
      ),
    );
    await seedWork(db, "run", "box", { leaseUntil: 100 });

    expect(await db.run((q) => itemRunnerFollowUpTargetSteps(q, "item", 99))).toEqual({
      runId: "run",
      generation: 1,
      version: "0.1.12",
    });
    expect(await db.run((q) => itemRunnerFollowUpTargetSteps(q, "item", 100))).toBeNull();
    expect(await db.run((q) => itemRunnerFollowUpTargetSteps(q, "idle", 0))).toBeNull();

    await db.run((q) => insertRunnerFollowUpSteps(q, { ...key, body: "first", createdAt: 1 }));
    await db.run((q) => insertRunnerFollowUpSteps(q, { ...key, body: "second", createdAt: 2 }));
    await db.run((q) =>
      insertRunnerFollowUpSteps(q, { runId: "run", generation: 2, body: "other", createdAt: 3 }),
    );
    expect(
      await db.run((q) =>
        insertRunnerFollowUpSteps(q, {
          ...key,
          body: "third",
          createdAt: 4,
          key: "message-1",
        }),
      ),
    ).toBe(true);
    expect(
      await db.run((q) =>
        insertRunnerFollowUpSteps(q, {
          ...key,
          body: "third",
          createdAt: 5,
          key: "message-1",
        }),
      ),
    ).toBe(false);
    expect(await db.run((q) => runnerFollowUpsAfterSteps(q, key, 0))).toEqual([
      { sequence: 1, body: "first" },
      { sequence: 2, body: "second" },
      { sequence: 3, body: "third" },
    ]);
    expect(await db.run((q) => runnerFollowUpsAfterSteps(q, key, 1))).toEqual([
      { sequence: 2, body: "second" },
      { sequence: 3, body: "third" },
    ]);
  });

  test("a task command takes keyed follow-ups only on runners that poll them", async () => {
    const db = await connected(connect);
    await seedRunner(db, "box");
    await seed(db, (q) =>
      q.orm
        .insert(q.t.runnerHostStatus)
        .values({ runnerId: "box", runnerVersion: "0.1.147", reportedAt: 0 }),
    );
    await db.run((q) => insertWorkItemSteps(q, "item"));
    await db.run((q) =>
      q.exec(
        q.orm.update(q.t.workItem).set({ currentRunId: "run" }).where(eq(q.t.workItem.id, "item")),
      ),
    );
    await seedWork(db, "run", "box", { leaseUntil: 100 });
    const command = {
      type: "task",
      id: "command",
      runId: "run",
      itemId: "item",
      generation: 1,
    } as unknown as RunnerCommand;
    const work = {
      currentSteps: () => syncSteps(() => ({ command })),
    } as unknown as Parameters<typeof createRunnerResults>[0]["work"];
    const results = createRunnerResults({ store: db, work, now: () => 1 });

    expect(await results.deliverFollowUp("item", "Use the blue palette.", "message-1")).toBe(false);
    await db.run((q) =>
      q.exec(
        q.orm
          .update(q.t.runnerHostStatus)
          .set({ runnerVersion: "0.1.148" })
          .where(eq(q.t.runnerHostStatus.runnerId, "box")),
      ),
    );
    expect(await results.deliverFollowUp("item", "Use the blue palette.", "message-1")).toBe(true);
    expect(await results.deliverFollowUp("item", "Use the blue palette.", "message-1")).toBe(true);
    expect(await db.run((q) => runnerFollowUpsAfterSteps(q, key, 0))).toEqual([
      { sequence: 1, body: "Use the blue palette." },
    ]);
  });
  test("native guidance handoff and receipt commit together before a new generation", async () => {
    const db = await connected(connect);
    await seedRunner(db, "box");
    await seed(
      db,
      (q) =>
        q.orm.insert(q.t.runnerHostStatus).values({
          runnerId: "box",
          runnerVersion: "0.1.148",
          reportedAt: 0,
        }),
      (q) =>
        q.orm.insert(q.t.workspace).values({
          id: "native-workspace",
          name: "Test workspace",
          createdAt: 0,
        }),
      (q) =>
        q.orm.insert(q.t.workspaceUser).values({
          id: "sender",
          linearUserId: "sender-linear",
          name: "Pat",
          email: "pat@example.invalid",
        }),
      (q) =>
        q.orm.insert(q.t.workspaceMember).values({
          workspaceId: "native-workspace",
          userId: "sender",
          role: "member",
          source: "manual",
          active: 1,
          checkedAt: 0,
        }),
    );
    await db.run((q) => insertWorkItemSteps(q, "item"));
    await seed(db, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({
          linearIssueId: null,
          linearIdentifier: null,
          sessionKey: null,
          state: "running",
          currentRunId: "run",
          ownerUserId: "sender",
        })
        .where(eq(q.t.workItem.id, "item")),
    );
    await seedWork(db, "run", "box", { leaseUntil: 100 });
    const item = (await getWorkItem(db, "item"))!;
    const { message: row } = await insertSessionMessageOnce(db, {
      itemId: item.id,
      sessionId: item.sessionId,
      workspaceId: "native-workspace",
      userId: "sender",
      body: "A",
      requestKey: "item:sender:one",
      now: 1,
    });
    expect(await db.run((q) => claimSessionMessageSteps(q, row.id, 2, 0))).toBe(true);
    const command = {
      type: "task",
      id: "command",
      runId: "run",
      itemId: "item",
      generation: 1,
    } as unknown as RunnerCommand;
    const work = { currentSteps: () => syncSteps(() => ({ command })) } as unknown as Parameters<
      typeof createRunnerResults
    >[0]["work"];
    const results = createRunnerResults({ store: db, work, now: () => 3 });
    expect(await results.deliverFollowUp(item.id, row.body, row.requestKey)).toBe(true);
    expect(await getSessionMessageByKey(db, row.requestKey)).toMatchObject({ state: "delivered" });
    // Simulate a process disappearing immediately after the runner accepted the row.
    // Even if there is no current runner left, replay acknowledges the completed handoff.
    await seed(db, (q) =>
      q.orm.update(q.t.workItem).set({ currentRunId: null }).where(eq(q.t.workItem.id, item.id)),
    );
    expect(await results.deliverFollowUp(item.id, row.body, row.requestKey)).toBe(true);
    expect(await db.run((q) => runnerFollowUpsAfterSteps(q, key, 0))).toEqual([
      { sequence: 1, body: "A" },
    ]);
    const activities = await db.run((q) => q.all(q.orm.select().from(q.t.sessionActivity)));
    expect(activities.map((activity) => activity.body)).toEqual(["Pat sent a message: A"]);
  });
});
