import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Db } from "../src/db";
import { createAcpActivityReporter, createLinearSessionProgress } from "../src/loop";
import { tempStore } from "./pglite";
import { SAYS, statusWorld } from "./status-world";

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
  await (await w.progress()).complete();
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
    await again.plan([{ content: "Rank runners", status: "inProgress" }]);
    await w.list();
  }
  expect(w.sent()).toHaveLength(2);
});

test("the list keeps its canceled steps, and each other one is done once the checks start", async () => {
  const w = await sent();
  await (
    await w.progress()
  ).plan([
    { content: "Discarded approach", status: "canceled" },
    { content: "Chosen approach", status: "pending" },
  ]);
  for (let round = 0; round < 3; round++) {
    await (await w.progress()).complete();
    expect(await w.list()).toEqual([
      { content: "Discarded approach", status: "canceled" },
      { content: "Chosen approach", status: "completed" },
    ]);
  }
});
