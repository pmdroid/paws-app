import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { FakeClock, type WorkItemState } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  ensureLinearSession,
  insertQueuedItem,
  type Db,
} from "../src/db";
import { createFakeTracker } from "../src/linear";
import { Orchestrator } from "../src/loop";
import { tempStore } from "./pglite";

type Internals = {
  linearFiled: Map<string, unknown>;
  pullRequestReads: Set<string>;
  runStartHeads: Map<string, string>;
  authRetries: Map<string, number[]>;
  activitySeqs: Map<string, unknown>;
  replies: Map<string, { turn: string; count: number }>;
};

let root: string;
let db: Db;
let close: () => Promise<void>;
let orchestrator: Orchestrator;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "paws-cache-eviction-"));
  ({ db, close } = await tempStore());
  const clock = new FakeClock(1_000);
  orchestrator = new Orchestrator({
    store: db,
    jobs: new JobLoop(db, clock),
    outbox: new OutboxDispatcher(db, clock),
    clock,
    pawsRoot: root,
    tracker: createFakeTracker([
      {
        linearIssueId: "issue",
        identifier: "ENG-1",
        title: "Export rows",
        description: null,
        subIssues: [],
      },
    ]),
  });
});

afterEach(async () => {
  await orchestrator.shutdown();
  await close();
  rmSync(root, { recursive: true, force: true });
});

const internals = () => orchestrator as unknown as Internals;

async function itemIn(id: string, state: WorkItemState): Promise<void> {
  await insertQueuedItem(db, { id, sessionKey: `session-${id}`, now: 1_000 });
  await db.run((q) =>
    q.exec(q.orm.update(q.t.workItem).set({ state }).where(eq(q.t.workItem.id, id))),
  );
}

function remember(itemId: string): void {
  const cache = internals();
  cache.linearFiled.set(itemId, new Map([[`run-${itemId}`, 1]]));
  cache.pullRequestReads.add(itemId);
  cache.runStartHeads.set(itemId, "abc123");
  cache.authRetries.set(itemId, [1_000]);
  cache.activitySeqs.set(itemId, new Map([[`run-${itemId}:live`, 3]]));
  cache.replies.set(itemId, { turn: `run-${itemId}:1`, count: 1 });
}

const CACHES = [
  "linearFiled",
  "pullRequestReads",
  "runStartHeads",
  "authRetries",
  "activitySeqs",
  "replies",
] as const;

function remembered(itemId: string): string[] {
  const cache = internals();
  return CACHES.filter((name) => cache[name].has(itemId));
}

test("the execution pass forgets what it kept for items that ended and keeps the rest", async () => {
  const kept = [...CACHES];
  for (const [id, state] of [
    ["merged", "merged"],
    ["cancelled", "cancelled"],
    ["completed", "completed"],
    ["failed", "failed"],
    ["running", "running"],
    ["waiting", "awaiting_input"],
  ] as const) {
    await itemIn(id, state);
    remember(id);
  }
  remember("deleted");
  expect(remembered("merged")).toEqual(kept);

  await orchestrator.reconcileExecution();

  for (const id of ["merged", "cancelled", "completed", "failed", "deleted"])
    expect(remembered(id)).toEqual([]);
  expect(remembered("running")).toEqual(kept);
  expect(remembered("waiting")).toEqual(kept);
});

test("an intake outside a created event keeps no Linear reads for the caller to take", async () => {
  await ensureLinearSession(db, {
    sessionId: "session",
    issueId: "issue",
    organizationId: "org",
    creatorId: "lead",
    now: 1_000,
  });
  const admitted = await orchestrator.intakeLinearTask("issue", "session", "task");
  expect(admitted).toMatchObject({ ok: true, alreadyExisted: false });
  expect(orchestrator.takeIntakeReads("session")).toBeUndefined();
});
