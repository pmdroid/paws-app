import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { systemClock } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  applyWorkItemEvent,
  beginImplementRun,
  blockConversation,
  getConversationSteps,
} from "../src/db";
import { remoteCommandsGoneSteps } from "../src/runner-backend";
import { RUNNER_LIVE_GRACE_MS, createRunnerWork } from "../src/runner-work";
import { tempHome } from "./helpers";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { attachTestWork, TEST_STARTER, TEST_WORKSPACE, testIssue } from "./start-work";

async function blockedAfterCleanupFailure() {
  const { db, close } = await tempStore();
  let now = Date.now();
  const journal: string[] = [];
  const orchestrator = attachTestWork({
    store: db,
    pawsRoot: tempHome(),
    jobs: new JobLoop(db, systemClock),
    outbox: new OutboxDispatcher(db, systemClock),
    issues: [testIssue("PAS-763")],
    journal: (line) => journal.push(line),
    remoteExecution: {
      agentForItem: () => {
        throw new Error("Unexpected agent");
      },
      agentForSession: () => {
        throw new Error("Unexpected agent");
      },
      commandsGone: (q, itemId, since) => remoteCommandsGoneSteps(q, itemId, since),
    },
  });
  const { id: itemId } = await orchestrator.startIssue();
  const { run } = await beginImplementRun(db, itemId, now);
  await seed(
    db,
    (q) =>
      q.orm.insert(q.t.runner).values({
        id: "agentbox",
        workspaceId: TEST_WORKSPACE,
        ownerUserId: TEST_STARTER,
        name: "agentbox",
        status: "active",
        createdAt: now,
      }),
    (q) =>
      q.orm.insert(q.t.runnerCommand).values({
        id: "command",
        runnerId: "agentbox",
        runId: run.id,
        generation: 1,
        kind: "run",
        envelope: "{}",
        expiresAt: now + 600_000,
        acknowledgedAt: now,
      }),
    (q) =>
      q.orm.insert(q.t.runnerWork).values({
        runId: run.id,
        runnerId: "agentbox",
        workspaceId: TEST_WORKSPACE,
        generation: 1,
        runnerFence: 0,
        commandId: "command",
        leaseUntil: now + 60_000,
      }),
  );
  await applyWorkItemEvent(db, itemId, "run_failed");
  await blockConversation(db, itemId, now);
  const keys = generateKeyPairSync("ed25519");
  const work = createRunnerWork({
    store: db,
    keyId: "fixture",
    privateKey: keys.privateKey,
    eventKey: Buffer.alloc(32, 7),
    now: () => now,
  });
  return {
    orchestrator,
    runId: run.id,
    async heartbeat(live: { runId: string; generation: number }[]) {
      now += RUNNER_LIVE_GRACE_MS;
      await work.heartbeat("agentbox", 1, {}, undefined, undefined, undefined, undefined, live);
    },
    blocked: async () => (await db.run((q) => getConversationSteps(q, itemId))).blocked,
    releases: () => journal.filter((line) => line.includes("conversation block cleared")),
    close: () =>
      orchestrator
        .shutdown()
        .catch(() => undefined)
        .finally(close),
  };
}

test("a blocked conversation is released once, after the restarted runner reports the command gone", async () => {
  const f = await blockedAfterCleanupFailure();
  try {
    await f.orchestrator.releaseCleanupBlocks();
    expect(await f.blocked()).toBe(true);

    await f.heartbeat([]);
    await f.orchestrator.releaseCleanupBlocks();
    expect(await f.blocked()).toBe(false);
    expect(f.releases()).toHaveLength(1);

    await f.orchestrator.releaseCleanupBlocks();
    expect(f.releases()).toHaveLength(1);
  } finally {
    await f.close();
  }
}, 20_000);

test("a runner that still reports the command keeps the block", async () => {
  const f = await blockedAfterCleanupFailure();
  try {
    const live = [{ runId: f.runId, generation: 1 }];
    await f.heartbeat(live);
    await f.heartbeat(live);
    await f.orchestrator.releaseCleanupBlocks();
    expect(await f.blocked()).toBe(true);
    expect(f.releases()).toEqual([]);

    await f.heartbeat([]);
    await f.orchestrator.releaseCleanupBlocks();
    expect(await f.blocked()).toBe(false);
  } finally {
    await f.close();
  }
}, 20_000);
