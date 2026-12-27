import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeClock } from "../core";
import {
  JobLoop,
  OutboxDispatcher,
  beginImplementRun,
  getWorkItem,
  insertQueuedItem,
  sessionActivitySteps,
  type Db,
} from "../db";
import { Orchestrator } from "./orchestrator";
import { tempStore } from "../../test/pglite";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "paws-post-queue-"));
  const db = (await tempStore()).db;
  const clock = new FakeClock(1_000);
  const sqlite = db;
  const gate: { held: Promise<void> | null } = { held: null };
  const store = {
    ...sqlite,
    transaction: async (body) => {
      if (gate.held) await gate.held;
      return await sqlite.transaction(body);
    },
  } as Db;
  const journal: string[] = [];
  const orchestrator = new Orchestrator({
    store,
    clock,
    jobs: new JobLoop(db, clock),
    outbox: new OutboxDispatcher(db, clock),
    pawsRoot: root,
    journal: (line) => journal.push(line),
  });
  await insertQueuedItem(db, { id: "ENG-7", now: clock.now() });
  await beginImplementRun(db, "ENG-7", clock.now());
  const item = (await getWorkItem(db, "ENG-7"))!;
  const post = (key: string) => orchestrator["post"](item, "response", `Body ${key}.`, key);
  const texts = async () =>
    (await db.run((q) => sessionActivitySteps(q, { itemId: "ENG-7", sessionIds: [] }))).map(
      (row) => row.body,
    );
  return {
    orchestrator,
    gate,
    journal,
    post,
    texts,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

test("posts issued back to back land in call order", async () => {
  const f = await fixture();
  try {
    let release = () => {};
    f.gate.held = new Promise<void>((resolve) => (release = resolve));
    void f.post("first");
    void f.post("second");
    void f.post("third");
    expect(await f.texts()).toEqual([]);
    release();
    await f.orchestrator.flushPosts();
    expect(await f.texts()).toEqual(["Body first.", "Body second.", "Body third."]);
  } finally {
    await f.cleanup();
  }
});

test("a failing post is journalled and the next post still lands", async () => {
  const f = await fixture();
  try {
    const failed = f.orchestrator["queuePost"]("ENG-7", function* () {
      yield* [];
      throw new Error("post broke");
    });
    void f.post("after");
    await f.orchestrator.flushPosts();
    expect(await failed).toBeUndefined();
    expect(await f.texts()).toEqual(["Body after."]);
    expect(f.journal.some((line) => line.includes("post broke"))).toBe(true);
  } finally {
    await f.cleanup();
  }
});

test("shutdown waits for queued posts", async () => {
  const f = await fixture();
  try {
    f.gate.held = new Promise<void>((resolve) => setTimeout(resolve, 20));
    void f.post("queued");
    await f.orchestrator.shutdown();
    expect(await f.texts()).toEqual(["Body queued."]);
  } finally {
    await f.cleanup();
  }
});
