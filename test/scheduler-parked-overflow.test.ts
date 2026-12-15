import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { JOB_KIND } from "../src/core";
import {
  claimNextJob,
  enqueueJob,
  getJob,
  insertIssueVmSteps,
  insertRun,
  saveSchedulerAdmissionSteps,
  setJournalSink,
  syncSteps,
  updateLiveIssueVmStateSteps,
  type Db,
  type ItemRunnerVerdictsOutcome,
} from "../src/db";
import { itemRunnerVerdictsOutcomeSteps } from "../src/runner-placement";
import { dispatch } from "../src/scheduler";
import { workspaceAdmission } from "./fake-workspace";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { NOW, workspaceWithRunners } from "./runner-slot-fixture";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

async function strandedItem({
  claim = "parked" as "parked" | "lost" | "live",
  queue: kind = JOB_KIND.start as string,
  last = "revoked" as "revoked" | "draining" | "paused",
  waitedOn = "none" as "none" | "last",
} = {}) {
  const { db, close } = await tempStore();
  closers.push(close);
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  closers.push(async () => restore());
  const { pair, queue, workspace, userId } = await workspaceWithRunners(db);
  const item = `a-${crypto.randomUUID()}`;
  const other = `b-${crypto.randomUUID()}`;
  const revoked = await pair(last, 1, null);
  const foreign = await pair("paws-iv-other", 1, null);
  const runner = (id: string, set: object) =>
    seed(db, (q) => q.orm.update(q.t.runner).set(set).where(eq(q.t.runner.id, id)));
  await runner(revoked, { status: last, revokedAt: last === "revoked" ? NOW - 60_000 : null });
  await runner(foreign, { lastSeenAt: NOW - 60 * 60_000 });
  await queue(item);
  await queue(other);
  await db.run(function* (q) {
    const id = yield* insertIssueVmSteps(q, {
      workspaceId: workspace.id,
      memberUserId: userId,
      itemId: other,
      provider: "boat",
      now: NOW,
    });
    yield* updateLiveIssueVmStateSteps(q, { id, state: "awake", now: NOW });
    yield* q.exec(
      q.orm.update(q.t.issueVm).set({ runnerId: foreign }).where(eq(q.t.issueVm.id, id)),
    );
  });
  const run = await insertRun(db, { itemId: item, now: NOW - 120_000, status: "ended" });
  await seed(db, (q) =>
    q.orm.insert(q.t.runnerWork).values({
      runId: run.id,
      runnerId: revoked,
      workspaceId: workspace.id,
      generation: 1,
      runnerFence: 0,
      commandId: "command-1",
      leaseUntil: NOW - 60_000,
      endedAt: NOW - 60_000,
    }),
  );
  const runnerIds = waitedOn === "last" ? [revoked] : [];
  const jobId = await enqueueJob(db, {
    queue: kind,
    payload: {
      itemId: item,
      handoff: "keep this",
      capacityWait: { since: NOW, attempt: 1, runnerIds },
    },
    runAt: claim === "parked" ? NOW + 5 * 60_000 : NOW - 60_000,
    now: NOW - 60_000,
  });
  await db.run((q) =>
    saveSchedulerAdmissionSteps(q, {
      itemId: item,
      jobId,
      repositoryKey: "pmdroid/paws-app",
      sessionId: `session-${item}`,
      now: NOW - 60_000,
    }),
  );
  if (claim !== "parked") {
    const leaseMs = claim === "lost" ? 30_000 : 60 * 60_000;
    expect((await claimNextJob(db, { leaseMs, now: NOW - 31_000 }))?.id).toBe(jobId);
  }
  return { db, lines, item, other, jobId };
}

function ticker(db: Db, outcome?: (itemId: string) => ItemRunnerVerdictsOutcome | undefined) {
  const requests: string[] = [];
  const cold = new Set<string>();
  const tick = (now: number) =>
    dispatch(db, {
      now,
      admission: workspaceAdmission(db),
      itemRunners: (q, itemId) => {
        const given = outcome?.(itemId);
        if (given) return syncSteps(() => given);
        if (!cold.has(itemId)) {
          cold.add(itemId);
          return syncSteps(() => ({ missing: "admission_pending" as const, read: "repository" }));
        }
        return itemRunnerVerdictsOutcomeSteps(q, db, { itemId, agent: "claude", now });
      },
      issueVm: (_q, itemId, options) =>
        syncSteps(() => {
          if (options?.create !== false) requests.push(itemId);
          return { wait: "Waiting for its issue VM to be created" };
        }),
    });
  return { tick, requests };
}

async function overflowsWithinTwoTicks(given: Parameters<typeof strandedItem>[0]) {
  const stranded = await strandedItem(given);
  const { tick, requests } = ticker(stranded.db);
  await tick(NOW);
  await tick(NOW + 30_000);
  return { ...stranded, requests: requests.filter((id) => id === stranded.item) };
}

test.each([
  ["parked", JOB_KIND.start, "none"],
  ["lost", JOB_KIND.start, "none"],
  ["parked", JOB_KIND.start, "last"],
  ["lost", JOB_KIND.resume, "last"],
] as const)(
  "a fresh process overflows a %s %s job waiting on %s runners within two ticks",
  async (claim, queue, waitedOn) => {
    const { db, jobId, requests } = await overflowsWithinTwoTicks({ claim, queue, waitedOn });
    expect(requests).toHaveLength(1);
    const job = (await getJob(db, jobId))!;
    const kept = { itemId: expect.any(String), handoff: "keep this" };
    expect([job.status, job.payload]).toEqual(
      queue === JOB_KIND.start ? ["cancelled", expect.anything()] : ["pending", kept],
    );
  },
);

test.each([
  ["draining", 1],
  ["paused", 0],
] as const)("an owner whose only runner is %s gets %d VM requests", async (last, count) => {
  const { requests } = await overflowsWithinTwoTicks({ last });
  expect(requests).toHaveLength(count);
});

test("a capacity wait claimed by a live worker stays held and is not journaled", async () => {
  const { db, lines, item } = await strandedItem({ claim: "live" });
  const { tick, requests } = ticker(db);
  await tick(NOW);
  await tick(NOW + 30_000);
  expect(requests).not.toContain(item);
  expect(lines.some((line) => line.includes(`no_overflow item=${item} `))).toBe(false);
});

test("an item left without overflow journals why once per ten minutes", async () => {
  const { db, lines, item } = await strandedItem();
  const { tick } = ticker(db, (itemId) =>
    itemId === item ? { missing: "admission_pending", read: "repository" } : undefined,
  );
  const reasons = () =>
    lines.filter((line) => line.startsWith(`scheduler no_overflow item=${item} `));
  await tick(NOW);
  expect(reasons()).toEqual([`scheduler no_overflow item=${item} reason=held`]);
  await tick(NOW + 5 * 60_000);
  expect(reasons()).toHaveLength(1);
  await tick(NOW + 10 * 60_000);
  expect(reasons()).toHaveLength(2);
});
