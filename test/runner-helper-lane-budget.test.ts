import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { runAgent } from "../src/acp";
import { RunnerSlotsBusyError, systemClock } from "../src/core";
import { JobLoop, OutboxDispatcher, getTaskMode, listWorkItems } from "../src/db";
import { createFakeTracker, type AcceptedLinearEvent } from "../src/linear";
import { attachPlain as attachOrchestrator } from "./scripted-intake";
import { tempHome } from "./helpers";
import { workspaceAdmission } from "./fake-workspace";
import { tempStore } from "./pglite";

const event: AcceptedLinearEvent = {
  dedupeKey: "created",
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

test("without a key, new work becomes code without sending a command to the runner helper lane", async () => {
  const home = tempHome();
  const root = join(home, "paws");
  mkdirSync(root);
  const { db, close } = await tempStore();
  const tracker = createFakeTracker([
    {
      linearIssueId: "issue",
      identifier: "ENG-1",
      title: "Explain the queue",
      description: null,
      subIssues: [],
    },
  ]);
  const outcome: Error = new RunnerSlotsBusyError(
    "Queued: the runner's helper lane is busy. Paws retries when it frees.",
  );
  let intake = true;
  const helperCalls: string[] = [];
  const failing = (purpose: string) => async (_options: Parameters<typeof runAgent>[0]) => {
    helperCalls.push(purpose);
    throw outcome;
  };
  const jobs = new JobLoop(db, systemClock);
  const outbox = new OutboxDispatcher(db, systemClock);
  const orchestrator = attachOrchestrator({
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    home,
    pawsRoot: root,
    tracker,
    linearTaskModes: true,
    launch: () => {
      throw new Error("Remote execution must not launch a local agent");
    },
    remoteExecution: {
      slotFree: async () => !intake,
      agentForSession: (_sessionId, purpose) => failing(purpose),
      agentForItem: () => failing("work"),
    },
  });
  try {
    await orchestrator.onLinearEvent(event);
    intake = false;
    const itemId = (await listWorkItems(db))[0]!.id;
    await jobs.tick();
    expect(await getTaskMode(db, itemId)).toBe("code");
    expect(helperCalls).not.toContain("classify");
    expect(helperCalls).not.toContain("select_repository");
  } finally {
    await orchestrator.shutdown().catch(() => undefined);
    await outbox.idle();
    await close();
  }
}, 20_000);
