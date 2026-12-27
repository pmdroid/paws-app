import { rm } from "node:fs/promises";
import { afterEach, expect, test } from "bun:test";
import { runAgent } from "../src/acp";
import type { Clock } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  getWorkItem,
  insertLinkAsk,
  listWorkItems,
  openLinkAsks,
  recordAgentUsageSteps,
  saveTaskMode,
  spendSplitGrantedSteps,
} from "../src/db";
import { createFakeTracker } from "../src/linear";
import { attachPlain as attachOrchestrator } from "./scripted-intake";
import { dispatch } from "../src/scheduler";
import { workspaceAdmission } from "./fake-workspace";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { workspaceWithRunners } from "./runner-slot-fixture";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function splitJob(used: boolean, staged: boolean) {
  const pawsRoot = tempHome();
  const { db, close } = await tempStore();
  const { pair } = await workspaceWithRunners(db);
  await pair("agentbox", 1, null);
  const clock: Clock = { now: () => Date.now(), mono: () => Math.floor(performance.now()) };
  const jobs = new JobLoop(db, clock, { concurrency: 1, pollMs: 5 });
  const issue = { linearIssueId: "issue-0", identifier: "ENG-1", title: "Task", description: null };
  let dispatched = 0;
  const orchestrator = attachOrchestrator({
    ...{ store: db, admission: workspaceAdmission(db), jobs, clock, pawsRoot },
    ...{ outbox: new OutboxDispatcher(db, clock), linearTaskModes: true, journal: () => {} },
    tracker: createFakeTracker([{ ...issue, subIssues: [] }]),
    launch: () => ({ command: "false", args: [], env: process.env }),
    remoteExecution: {
      dispatchOnAssignment: true,
      agentForItem: (_itemId, onDispatch) => async (input) => {
        if (!staged) throw new Error("input staging failed");
        const update = { sessionUpdate: "tool_call", toolCallId: "t1", title: "Read" };
        await input.onEvent?.({ type: "session_update", update } as never);
        await db.transaction((q) => onDispatch!(q, input.runId!, "agentbox"));
        dispatched++;
        throw new Error("the fake runner stops after the dispatch");
      },
      agentForSession: () => runAgent,
    },
  });
  cleanups.push(async () => {
    await orchestrator.shutdown();
    await close();
    await rm(pawsRoot, { recursive: true, force: true });
  });
  await orchestrator.onLinearEvent({
    ...{ dedupeKey: "created", deliveryId: null, source: "webhook", action: "created" },
    ...{ sessionId: "session-0", issueId: "issue-0", activityId: null, actorId: null },
    ...{ body: null, signal: null, updatedAtMs: Date.now(), payload: "{}" },
  });
  const item = (await listWorkItems(db))[0]!;
  await saveTaskMode(db, item.id, "plan");
  const now = Date.now();
  await seed(
    db,
    (q) => q.orm.update(q.t.workItem).set({ delegatedBy: "delegator-1" }),
    (q) =>
      q.orm.insert(q.t.question).values({
        ...{ id: "spend-q", itemId: item.id, sessionId: "session-0", body: "Spend?" },
        ...{ status: "answered", createdAt: now },
      }),
  );
  const held = { reason: "answer" as const, handoff: "", payload: {} };
  const spend = { spentUsd: 60, runs: 1, budgetUsd: 60, stepUsd: 60, grantedUsd: 0, held };
  await insertLinkAsk(db, {
    ...{ questionId: "spend-q", itemId: item.id, kind: "spend", headCommit: "", link: "" },
    ...{ title: "Spend", detail: "", answerers: [], createdAt: now },
    spend: { ...spend, ...(used ? { splitStartedAt: now } : {}) },
  });
  await seed(
    db,
    (q) => q.orm.update(q.t.linkAsk).set({ decision: "split", closedAt: now }),
    (q) =>
      q.orm.update(q.t.job).set({
        maxAttempts: 1,
        payload: { itemId: item.id, spendSplit: "spend-q", handoff: "Split.", reason: "answer" },
      }),
  );
  await db.transaction((q) =>
    recordAgentUsageSteps(q, () => undefined, {
      ...{ runId: "run-a", generation: 1, commandId: "c1", itemId: item.id },
      ...{ workspaceId: "ws", repository: null, agent: "claude", model: null, accountId: null },
      ...{ observedAt: now, usage: { cost: { amount: 60, currency: "USD" } } },
    }),
  );

  await dispatch(db, { now: Date.now(), admission: workspaceAdmission(db) });
  await jobs.tick();
  return { db, item, dispatched: () => dispatched };
}

test("a used split grant on the job's final attempt reopens the spend question after a tool call", async () => {
  const { db, item, dispatched } = await splitJob(true, true);
  expect(dispatched()).toBe(0);
  expect((await getWorkItem(db, item.id))?.state).toBe("awaiting_input");
  const asks = await openLinkAsks(db, item.id);
  expect(asks.map((ask) => ask.kind)).toEqual(["spend"]);
  expect(asks[0]!.spend?.held.payload).not.toHaveProperty("spendSplit");
}, 60_000);

test("a staging failure at the runner before assignment leaves the split grant unused", async () => {
  const { db } = await splitJob(false, false);
  expect(await db.run((q) => spendSplitGrantedSteps(q, "spend-q"))).toBe(true);
}, 60_000);
