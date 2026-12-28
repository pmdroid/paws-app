import { fixtureRepositoryConfig } from "./fixture-agents";
import { expect, test } from "bun:test";
import { systemClock } from "../src/core";
import { JobLoop, OutboxDispatcher, enqueueOutbox, listOutbox } from "../src/db";
import { attachOrchestrator } from "../src/loop";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";

test("a transport that ignores abort cannot hold its own workflow step past the wait bound", async () => {
  const { db, close } = await tempStore();
  const outbox = new OutboxDispatcher(db, systemClock);
  const orchestrator = attachOrchestrator({
    readRepositoryConfig: fixtureRepositoryConfig,
    store: db,
    pawsRoot: tempHome(),
    jobs: new JobLoop(db, systemClock),
    outbox,
    outboxWaitMs: 20,
  });
  const flush = () => (orchestrator as unknown as { flush(): Promise<void> }).flush();
  const entered = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  outbox.setHandler(async () => {
    entered.resolve();
    await held.promise;
  });
  const status = async () => (await listOutbox(db))[0]?.status;
  try {
    await enqueueOutbox(db, {
      target: "github",
      op: "comment",
      orderingKey: "slow",
      idempotencyKey: "slow",
      payload: { body: "Working." },
    });
    const slow = flush().then(() => "returned");
    await entered.promise;
    expect(await Promise.race([slow, Bun.sleep(1000).then(() => "blocked")])).toBe("returned");
    expect(await status()).toBe("pending");
    held.resolve();
    await outbox.idle();
    expect(await status()).toBe("sent");
  } finally {
    held.resolve();
    await outbox.idle();
    await orchestrator.shutdown();
    await close();
  }
});

test("the dispatcher settles one session while another session's transport stays open", async () => {
  const { db, close } = await tempStore();
  const dispatcher = new OutboxDispatcher(db, systemClock);
  const held = Promise.withResolvers<void>();
  dispatcher.setHandler(async (row) => {
    if (row.orderingKey === "A") await held.promise;
  });
  for (const key of ["A", "B"])
    await enqueueOutbox(db, {
      target: "github",
      op: "comment",
      orderingKey: key,
      idempotencyKey: key,
      payload: { body: key },
    });
  const status = async (key: string) =>
    (await listOutbox(db)).find((row) => row.orderingKey === key)?.status;
  try {
    expect(await dispatcher.tick()).toHaveLength(2);
    await dispatcher.idle((row) => row.orderingKey === "B");
    expect(await status("B")).toBe("sent");
    expect(await status("A")).toBe("pending");
    held.resolve();
    await dispatcher.idle();
    expect(await status("A")).toBe("sent");
  } finally {
    held.resolve();
    await dispatcher.idle();
    await close();
  }
});
