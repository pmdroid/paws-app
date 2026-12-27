import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { join } from "node:path";
import { FakeClock, systemClock } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  getWorkItem,
  insertQueuedItem,
  listOutbox,
  openPawsStore,
} from "../src/db";
import { attachPlain as attachOrchestrator } from "./scripted-intake";
import { createFakeTracker, type AcceptedLinearEvent } from "../src/linear";
import { tempHome } from "./helpers";
import { copyMigratedPglite, tempStore } from "./pglite";

function created(): AcceptedLinearEvent {
  return {
    dedupeKey: "session:session:created",
    deliveryId: null,
    source: "webhook",
    action: "created",
    sessionId: "session",
    issueId: "issue",
    activityId: null,
    body: null,
    signal: null,
    updatedAtMs: 1,
    payload: JSON.stringify({ agentSession: { creatorId: "human" } }),
  };
}

test("acknowledgement retry and duplicate replay preserve one activity UUID", async () => {
  const { db, close } = await tempStore();
  const clock = new FakeClock(1_000);
  const tracker = createFakeTracker();
  const outbox = new OutboxDispatcher(db, clock);
  const orchestrator = attachOrchestrator({
    store: db,
    clock,
    tracker,
    outbox,
    jobs: new JobLoop(db, clock),
    pawsRoot: tempHome(),
  });
  const ids: (string | undefined)[] = [];
  tracker.postProgress = async (update) => {
    ids.push(update.id);
    if (ids.length === 1) throw new Error("retry delivery");
  };
  try {
    const update = {
      sessionId: "session",
      kind: "thought" as const,
      body: "Picked up this issue.",
    };
    await orchestrator.sessionProgressReporter(created())(update);
    await orchestrator.sessionProgressReporter(created())(update);
    expect(ids).toHaveLength(0);
    expect((await listOutbox(db))[0]?.notBefore).toBe(6_000);
    clock.advance(5_000);
    await outbox.tick();
    await outbox.idle();
    expect(ids).toHaveLength(1);
    clock.advance(60_000);
    await orchestrator.sessionProgressReporter(created())(update);
    await outbox.tick();
    await outbox.idle();
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(ids[1]);
    expect(ids[0]).toBeString();
    expect(await listOutbox(db)).toHaveLength(1);
    expect((await listOutbox(db))[0]?.status).toBe("sent");
  } finally {
    await orchestrator.shutdown();
    await close();
  }
});

test("item Stop delivery retains one UUID through failure, reopen and duplicate replay", async () => {
  const pgliteDir = join(tempHome(), "pglite");
  await copyMigratedPglite(pgliteDir);
  let open = await openPawsStore({ url: null, pgliteDir });
  const clock = new FakeClock(1_000);
  const tracker = createFakeTracker();
  const ids: (string | undefined)[] = [];
  tracker.postProgress = async (update) => {
    ids.push(update.id);
    if (ids.length === 1) throw new Error("retry Stop delivery");
  };
  let outbox = new OutboxDispatcher(open.store, clock);
  const options = () => ({
    store: open.store,
    clock,
    tracker,
    outbox,
    jobs: new JobLoop(open.store, clock),
    pawsRoot: tempHome(),
  });
  let orchestrator = attachOrchestrator(options());
  try {
    await insertQueuedItem(open.store, { id: "stopped", sessionKey: "session" });
    const stop = {
      ...created(),
      dedupeKey: "stop-retry",
      action: "prompted" as const,
      signal: "stop",
      updatedAtMs: 1_000,
    };
    await orchestrator.onLinearEvent(stop);
    const row = (await listOutbox(open.store)).find((entry) => entry.delivery === "stop")!;
    const id = (row.payload as { id: string }).id;
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(ids).toEqual([id]);
    await orchestrator.shutdown();
    await outbox.idle();
    await open.close();
    open = await openPawsStore({ url: null, pgliteDir });
    clock.advance(60_000);
    outbox = new OutboxDispatcher(open.store, clock);
    orchestrator = attachOrchestrator(options());
    await orchestrator.onLinearEvent(stop);
    await outbox.tick();
    await outbox.idle();
    expect(ids).toEqual([id, id]);
    expect((await listOutbox(open.store)).find((entry) => entry.id === row.id)?.status).toBe(
      "sent",
    );
    await orchestrator.onLinearEvent(stop);
    expect(ids).toEqual([id, id]);
    expect((await listOutbox(open.store)).map((entry) => entry.op)).toEqual(["activity"]);
  } finally {
    await orchestrator.shutdown();
    await outbox.idle();
    await open.close();
  }
});

test("a merged item settles its delegation without a delegation summary", async () => {
  const { db, close } = await tempStore();
  const item = await insertQueuedItem(db, { id: "ENG-1", sessionKey: "session" });
  await db.run((q) =>
    q.exec(q.orm.update(q.t.workItem).set({ state: "merged" }).where(eq(q.t.workItem.id, item.id))),
  );
  const tracker = createFakeTracker([
    {
      linearIssueId: "lin-ENG-1",
      identifier: "ENG-1",
      title: "Task",
      description: null,
      subIssues: [{ linearIssueId: item.linearIssueId!, identifier: "ENG-1", title: "Task" }],
    },
  ]);
  const outbox = new OutboxDispatcher(db, systemClock);
  const orchestrator = attachOrchestrator({
    store: db,
    pawsRoot: tempHome(),
    tracker,
    jobs: new JobLoop(db, systemClock),
    outbox,
  });
  try {
    await orchestrator.onLinearEvent({ ...created(), issueId: "lin-ENG-1" });
    expect((await getWorkItem(db, item.id))?.state).toBe("merged");
    expect((await listOutbox(db)).some((row) => row.idempotencyKey.startsWith("epic-done:"))).toBe(
      false,
    );
    expect(tracker.progress.some((update) => update.body.includes("Epic complete"))).toBe(false);
    expect(tracker.progress.some((update) => update.body.includes("Epic abandoned"))).toBe(false);
  } finally {
    await orchestrator.shutdown();
    await outbox.idle();
    await close();
  }
});

test("shutdown waits for work a Linear event started", async () => {
  const { db: store, close } = await tempStore();
  const late: string[] = [];
  let fenced = false;
  const db = new Proxy(store, {
    get: (target, key) =>
      key === "run" || key === "transaction"
        ? (body: never) => {
            if (fenced) late.push(new Error(key).stack ?? key);
            return fenced ? Promise.reject(new Error("store fenced")) : target[key](body);
          }
        : Reflect.get(target, key),
  });
  await insertQueuedItem(db, { id: "ENG-1", sessionKey: "session" });
  const outbox = new OutboxDispatcher(db, systemClock);
  const orchestrator = attachOrchestrator({
    store: db,
    pawsRoot: tempHome(),
    tracker: createFakeTracker(),
    jobs: new JobLoop(db, systemClock),
    outbox,
    authorizeLinearEvent: async () => {
      await Bun.sleep(0);
      return { outcome: "accepted" };
    },
  });
  try {
    const received = orchestrator.onLinearEvent(created());
    await orchestrator.shutdown();
    fenced = true;
    await Promise.allSettled([received]);
    await outbox.idle();
    expect(late).toEqual([]);
  } finally {
    await close();
  }
});
