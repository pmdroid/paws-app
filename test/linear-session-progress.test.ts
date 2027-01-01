import { afterEach, beforeEach, expect, test } from "bun:test";
import { enqueueOutboxOnce, type Db } from "../src/db";
import { createAcpActivityReporter, createLinearSessionProgress } from "../src/loop";
import { tempStore } from "./pglite";
import { startTestWork, testIssue } from "./start-work";
import { SAYS, statusWorld } from "./status-world";

async function shown(key = "ENG-1") {
  const { db, close } = await tempStore();
  const item = await startTestWork(db, testIssue(key));
  return {
    [Symbol.asyncDispose]: close,
    item,
    progress: () => createLinearSessionProgress(db, item.sessionId, item.key, Date.now, item.id),
    openedPullRequest: () =>
      enqueueOutboxOnce(db, {
        target: "linear",
        op: "activity",
        orderingKey: item.sessionId,
        delivery: "ordered",
        idempotencyKey: `pull-request-ready:${item.id}:0`,
        about: "ready",
        payload: {
          sessionId: item.sessionId,
          itemId: item.id,
          kind: "response",
          body: "Opened PR #1",
        },
      }),
  };
}

let store: { db: Db; close(): Promise<void> };
beforeEach(async () => void (store = await tempStore()));
afterEach(() => store.close());

/* Why: What the tracker gets as the list that the agent made for itself. */
async function sent() {
  const world = await statusWorld(store.db);
  const item = await world.work("one");
  return {
    ...world,
    progress: () => createLinearSessionProgress(store.db, item.sessionId, item.key),
    async list() {
      world.at.now += 2 * 60_000;
      await world.look.all();
      await world.mirror.deliver();
      return world.sent().at(-1)!.plan;
    },
  };
}

test("the agent's own list goes out beside the steps of the work", async () => {
  const w = await sent();
  const progress = await w.progress();
  const saved = Promise.withResolvers<void>();
  const reporter = createAcpActivityReporter(
    () => {},
    (steps) => void progress.plan(steps).then(saved.resolve, saved.reject),
  );
  reporter.onEvent({
    type: "session_update",
    sessionId: "acp",
    update: {
      sessionUpdate: "plan",
      entries: [
        { content: "Read export code", status: "completed", priority: "medium" },
        { content: "Implement CSV", status: "in_progress", priority: "high" },
        { content: "Add coverage", status: "pending", priority: "medium" },
      ],
    },
  });
  await saved.promise;
  expect(await w.list()).toEqual([
    { content: "Read export code", status: "completed" },
    { content: "Implement CSV", status: "inProgress" },
    { content: "Add coverage", status: "pending" },
  ]);
  expect(w.sent().at(-1)!.status).toEqual(SAYS);
  await (await w.progress()).phase("verifying");
  expect((await w.list()).every((step) => step.status === "completed")).toBe(true);
});

test("a step of the list that changed waits two minutes, and the same list goes out once", async () => {
  const w = await sent();
  const progress = await w.progress();
  const tell = async () => {
    await w.look.all();
    await w.mirror.deliver();
  };
  await progress.plan([{ content: "Rank runners", status: "inProgress" }]);
  await tell();
  expect(w.sent()).toHaveLength(1);
  expect(await w.list()).toEqual([{ content: "Rank runners", status: "inProgress" }]);
  for (let round = 0; round < 3; round++) {
    const again = await w.progress();
    await again.phase("implementing");
    await again.plan([{ content: "Rank runners", status: "inProgress" }]);
    await w.list();
  }
  expect(w.sent()).toHaveLength(2);
});

test("the list keeps its canceled steps, and no later phase takes back a completed one", async () => {
  const w = await sent();
  await (
    await w.progress()
  ).plan([
    { content: "Discarded approach", status: "canceled" },
    { content: "Chosen approach", status: "pending" },
  ]);
  for (let round = 0; round < 3; round++)
    for (const phase of ["verifying", "publishing", "merging"] as const) {
      await (await w.progress()).phase(phase);
      expect(await w.list()).toEqual([
        { content: "Discarded approach", status: "canceled" },
        { content: "Chosen approach", status: "completed" },
      ]);
    }
});

test("a reporter from before keeps the phase that a newer one saved", async () => {
  await using f = await shown();
  const captured = await f.progress();
  await captured.phase("implementing");
  await (await f.progress()).phase("merging");
  await f.openedPullRequest();
  await captured.plan([{ content: "Repair CI", status: "inProgress" }]);
  expect(await (await f.progress()).keepalive(null)).toBe("Merging ENG-1.");
});

test("with an open pull request the work goes back to no phase from before it", async () => {
  await using f = await shown();
  await (await f.progress()).phase("merging");
  await f.openedPullRequest();
  for (const phase of ["implementing", "fixing", "verifying"] as const) {
    await (await f.progress()).phase(phase);
    expect(await (await f.progress()).keepalive(null)).toBe("Merging ENG-1.");
  }
  await (await f.progress()).phase("waiting_ci");
  expect(await (await f.progress()).keepalive(null)).toBe("Waiting for GitHub CI on ENG-1.");
});

test("the keepalive names the current agent step, else the last line, else the phase", async () => {
  await using f = await shown("PAS-1");
  const progress = await f.progress();
  await progress.phase("implementing");
  expect(await progress.keepalive(null)).toBe("Implementing PAS-1.");
  expect(await progress.keepalive("Found the cause in the scheduler.")).toBe(
    "Found the cause in the scheduler.",
  );
  await progress.plan([
    { content: "Read the scheduler", status: "completed" },
    { content: "Add coverage", status: "completed" },
    { content: "rank runners by load share", status: "inProgress" },
    { content: "Wire the setting", status: "pending" },
    { content: "Document it", status: "pending" },
  ]);
  expect(await progress.keepalive("Found the cause.")).toBe(
    "Step 3 of 5: rank runners by load share.",
  );
  expect(await (await f.progress()).keepalive(null)).toBe(
    "Step 3 of 5: rank runners by load share.",
  );
  await progress.plan([
    { content: "Read the scheduler", status: "completed" },
    { content: "Wire the setting", status: "pending" },
  ]);
  expect(await progress.keepalive(null)).toBe("Step 2 of 2: Wire the setting.");
  await progress.phase("verifying");
  expect(await progress.keepalive(null)).toBe("Verifying PAS-1.");
});

test("a restart keeps the list", async () => {
  await using f = await shown();
  await (
    await f.progress()
  ).plan([
    { content: "Read export code", status: "completed" },
    { content: "Implement CSV", status: "inProgress" },
  ]);
  const after = await f.progress();
  expect(await after.keepalive(null)).toBe("Step 2 of 2: Implement CSV.");
  await after.phase("implementing");
  expect(await after.keepalive(null)).toBe("Step 2 of 2: Implement CSV.");
});
