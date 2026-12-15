import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { JOB_KIND } from "../src/core";
import {
  enqueueJob,
  getJob,
  insertIssueVmSteps,
  insertRun,
  saveSchedulerAdmissionSteps,
  setJournalSink,
  syncSteps,
  updateLiveIssueVmStateSteps,
  type Db,
  type ItemRunnerVerdicts,
  type ItemRunnerVerdictsOutcome,
} from "../src/db";
import { dispatch } from "../src/scheduler";
import { workspaceAdmission } from "./fake-workspace";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { NOW, workspaceWithRunners } from "./runner-slot-fixture";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

async function strandedItem(claim: "parked" | "lost") {
  const { db, close } = await tempStore();
  closers.push(close);
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  closers.push(async () => restore());
  const { pair, queue, workspace, userId } = await workspaceWithRunners(db);
  const item = `a-${crypto.randomUUID()}`;
  const other = `b-${crypto.randomUUID()}`;
  const revoked = await pair("revoked", 1, null);
  await seed(db, (q) =>
    q.orm.update(q.t.runner).set({ status: "revoked" }).where(eq(q.t.runner.id, revoked)),
  );
  const foreign = await pair("paws-iv-other", 1, null);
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
  const jobId = await enqueueJob(db, {
    queue: JOB_KIND.start,
    payload: { itemId: item, capacityWait: { since: NOW - 60_000, attempt: 1, runnerIds: [] } },
    now: NOW,
  });
  await seed(db, (q) =>
    q.orm
      .update(q.t.job)
      .set(
        claim === "parked"
          ? { runAt: NOW + 5 * 60_000 }
          : { status: "running", lockedBy: "old-worker", lockedUntil: NOW - 1 },
      )
      .where(eq(q.t.job.id, jobId)),
  );
  await db.run((q) =>
    saveSchedulerAdmissionSteps(q, {
      itemId: item,
      jobId,
      repositoryKey: "pmdroid/paws-app",
      sessionId: `session-${item}`,
      now: NOW - 60_000,
    }),
  );
  return { db, lines, item, other, foreign, jobId };
}

function ticker(
  db: Db,
  foreign: string,
  outcome?: (itemId: string) => ItemRunnerVerdictsOutcome | undefined,
) {
  const requests: string[] = [];
  const verdicts = (itemId: string): ItemRunnerVerdictsOutcome =>
    outcome?.(itemId) ??
    ({
      repository: "pmdroid/paws-app",
      agent: "claude",
      runners: [
        {
          id: foreign,
          name: "paws-iv-other",
          rejection: "offline",
          code: "offline",
          hostConfig: null,
        },
      ],
    } satisfies ItemRunnerVerdicts);
  const tick = (now: number) =>
    dispatch(db, {
      now,
      admission: workspaceAdmission(db),
      itemRunners: (_q, itemId) => syncSteps(() => verdicts(itemId)),
      issueVm: (_q, itemId, options) =>
        syncSteps(() => {
          if (options?.create !== false) requests.push(itemId);
          return { wait: "Waiting for its issue VM to be created" };
        }),
    });
  return { tick, requests };
}

test.each(["parked", "lost"] as const)(
  "an item %s on a capacity wait with no runner overflows to an issue VM within two ticks",
  async (claim) => {
    const { db, item, foreign, jobId } = await strandedItem(claim);
    const { tick, requests } = ticker(db, foreign);
    await tick(NOW);
    if (!requests.includes(item)) await tick(NOW + 30_000);
    expect(requests).toContain(item);
    expect(requests.filter((id) => id === item)).toHaveLength(1);
    expect((await getJob(db, jobId))!.status).toBe("cancelled");
  },
);

test("a capacity wait claimed by a live worker stays held", async () => {
  const { db, item, foreign, jobId } = await strandedItem("parked");
  await seed(db, (q) =>
    q.orm
      .update(q.t.job)
      .set({ status: "running", lockedBy: "live-worker", lockedUntil: NOW + 60_000 })
      .where(eq(q.t.job.id, jobId)),
  );
  const { tick, requests } = ticker(db, foreign);
  await tick(NOW);
  await tick(NOW + 30_000);
  expect(requests).not.toContain(item);
});

test("an item left without overflow journals why once per ten minutes", async () => {
  const { db, lines, item, foreign, jobId } = await strandedItem("parked");
  await seed(db, (q) =>
    q.orm
      .update(q.t.job)
      .set({ status: "running", lockedBy: "live-worker", lockedUntil: NOW + 60 * 60_000 })
      .where(eq(q.t.job.id, jobId)),
  );
  const { tick } = ticker(db, foreign, (itemId) =>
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

test("a pinned item with no usable runner journals the pin as its reason", async () => {
  const { db, lines, item, other, foreign, jobId } = await strandedItem("parked");
  await seed(db, (q) => q.orm.delete(q.t.schedulerAdmission));
  await seed(db, (q) =>
    q.orm.update(q.t.job).set({ status: "cancelled" }).where(eq(q.t.job.id, jobId)),
  );
  const { tick, requests } = ticker(db, foreign, (itemId) =>
    itemId === item
      ? {
          repository: "pmdroid/paws-app",
          agent: "claude",
          pinnedRunnerId: "gone",
          runners: [],
        }
      : undefined,
  );
  await tick(NOW);
  expect(requests).not.toContain(item);
  expect(lines).toContain(`scheduler no_overflow item=${item} reason=pinned`);
  expect(lines.some((line) => line.includes(`no_overflow item=${other} `))).toBe(false);
});
