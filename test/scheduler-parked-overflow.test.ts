import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { JOB_KIND } from "../src/core";
import {
  claimNextJob,
  enqueueJob,
  getJob,
  getWorkItem,
  listWaitsSteps,
  openQuestionRowSteps,
  insertRun,
  saveSchedulerAdmissionSteps,
  setJournalSink,
  syncSteps,
  type Db,
} from "../src/db";
import { currentPhasesForItemsSteps } from "../src/item-phase";
import { sweepLiveness } from "../src/liveness";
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
  refusal = undefined as undefined | { reason: string; runnerFault?: true },
  live = false,
  queue: kind = JOB_KIND.start as string,
  last = "revoked" as "revoked" | "draining" | "paused",
} = {}) {
  const { db, close } = await tempStore();
  closers.push(close);
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  closers.push(async () => restore());
  const { pair, queue, workspace } = await workspaceWithRunners(db);
  const item = `a-${crypto.randomUUID()}`;
  const revoked = await pair(last, 1, null);
  const runner = (id: string, set: object) =>
    seed(db, (q) => q.orm.update(q.t.runner).set(set).where(eq(q.t.runner.id, id)));
  await runner(revoked, { status: last, revokedAt: last === "revoked" ? NOW - 60_000 : null });
  await queue(item);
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
  const runnerIds = kind === JOB_KIND.resume ? [revoked] : [];
  const jobId = await enqueueJob(db, {
    queue: kind,
    payload: {
      itemId: item,
      handoff: "keep this",
      capacityWait: { since: NOW, attempt: 1, runnerIds, ...refusal },
    },
    runAt: live ? NOW - 60_000 : NOW + 5 * 60_000,
    now: NOW - 60_000,
  });
  await db.run((q) =>
    saveSchedulerAdmissionSteps(q, {
      itemId: item,
      jobId,
      repositoryKey: "pmdroid/paws-app",
      now: NOW - 60_000,
    }),
  );
  if (live) expect((await claimNextJob(db, { leaseMs: 3_600_000, now: NOW }))?.id).toBe(jobId);
  return { db, lines, item, jobId, workspace };
}

test.each(["model", "runner_fault"] as const)(
  "a parked %s wait gets a queued deadline without losing the job",
  async (reason) => {
    const line =
      reason === "model" ? "No runner offers this model" : "The runner lost its connection";
    const { db, item, jobId, workspace } = await strandedItem({
      refusal: { reason: line, ...(reason === "runner_fault" ? { runnerFault: true } : {}) },
    });
    const now = NOW + 1_000;
    await dispatch(db, { now, admission: workspaceAdmission(db), queueStartTimeoutHours: 2 });
    const wait = (await db.run((q) => listWaitsSteps(q, [item]))).find(
      (row) => row.reason === reason,
    );
    const deadline = NOW + 2 * 3_600_000;
    expect(wait).toMatchObject({ reason, line, deadlineAt: deadline });
    const phases = await db.run((q) =>
      currentPhasesForItemsSteps(q, [item], now, {
        kind: "dashboard",
        workspaceId: workspace.id,
        runnerNames: "all",
        issues: "all",
        accessDetail: true,
      }),
    );
    expect(phases.get(item)?.currentPhase.text).toBe(line);
    const work = (await getWorkItem(db, item))!;
    const question = () => db.run((q) => openQuestionRowSteps(q, work.sessionId));
    await sweepLiveness(db, deadline - 1, { pickup: ["queued"] });
    expect(await question()).toBeNull();
    await sweepLiveness(db, deadline, { pickup: ["queued"] });
    expect((await question())?.body).toContain(line);
    expect((await getJob(db, jobId))?.status).toBe("pending");
  },
);

function ticker(db: Db, intake = false) {
  const requests: string[] = [];
  const tick = (now: number) =>
    dispatch(db, {
      now,
      admission: workspaceAdmission(db),
      itemRunners: (q, itemId) =>
        intake
          ? syncSteps(() => ({ missing: "vm_intake" as const }))
          : itemRunnerVerdictsOutcomeSteps(q, db, { itemId, agent: "claude", now }),
      issueVm: (_q, itemId, options) =>
        syncSteps(() => {
          if (options?.create !== false && !requests.includes(itemId)) requests.push(itemId);
          return { wait: "Waiting for its issue VM to be created" };
        }),
    });
  return { tick, requests };
}

test.each([
  [JOB_KIND.start, "revoked"],
  [JOB_KIND.resume, "draining"],
] as const)(
  "a fresh process overflows a parked %s job with a %s runner within two ticks",
  async (queue, last) => {
    const { db, jobId, item } = await strandedItem({ queue, last });
    const { tick, requests } = ticker(db);
    await tick(NOW);
    await tick(NOW + 30_000);
    expect(requests).toEqual([item]);
    const job = (await getJob(db, jobId))!;
    const kept = { itemId: expect.any(String), handoff: "keep this" };
    expect([job.status, job.payload]).toEqual(
      queue === JOB_KIND.start ? ["cancelled", expect.anything()] : ["pending", kept],
    );
  },
);

test("an expired admission waiting for issue VM intake overflows", async () => {
  const { db, item } = await strandedItem();
  const { tick, requests } = ticker(db, true);
  await tick(NOW);
  expect(requests).toEqual([item]);
});

test("a capacity wait claimed by a live worker stays held and is not journaled", async () => {
  const { db, lines, item } = await strandedItem({ live: true });
  const { tick, requests } = ticker(db);
  await tick(NOW);
  await tick(NOW + 30_000);
  expect(requests).not.toContain(item);
  expect(lines.some((line) => line.includes(`no_overflow item=${item} `))).toBe(false);
});

test("an item left without overflow journals why once per ten minutes", async () => {
  const { db, lines, item } = await strandedItem({ last: "paused" });
  const { tick } = ticker(db);
  const reasons = () =>
    lines.filter((line) => line.startsWith(`scheduler no_overflow item=${item} `));
  await tick(NOW);
  expect(reasons()).toEqual([`scheduler no_overflow item=${item} reason=held`]);
  await tick(NOW + 5 * 60_000);
  expect(reasons()).toHaveLength(1);
  await tick(NOW + 10 * 60_000);
  expect(reasons()).toHaveLength(2);
});
