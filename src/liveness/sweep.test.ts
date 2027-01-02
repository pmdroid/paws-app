import { expect, onTestFinished, test } from "bun:test";
import { eq } from "drizzle-orm";
import { tempStore } from "../../test/pglite";
import { seed } from "../../test/pglite-fixtures";
import { answerPg, askPg } from "../../test/questions";
import { workspaceWithRunners, NOW } from "../../test/runner-slot-fixture";
import { JOB_KIND, WAIT_INTERVAL, type DeadlineAction } from "../core";
import {
  applyWorkItemEventSteps,
  applyWorkCommandSteps,
  clearWaitSteps,
  enqueueJob,
  getJob,
  getWorkItem,
  listJobs,
  listWaitsSteps,
  openQuestionRowSteps,
  recordWaitSteps,
  type Q,
} from "../db";
import { questionEffects } from "../loop";
import { sweepLiveness } from "./sweep";

async function setup() {
  const { db, close } = await tempStore();
  onTestFinished(close);
  const { queue } = await workspaceWithRunners(db);
  await queue("a");
  const item = (await getWorkItem(db, "a"))!;
  const question = () => db.run((q) => openQuestionRowSteps(q, item.sessionId));
  const waits = () => db.run((q) => listWaitsSteps(q, ["a"]));
  const answer = (body: string, now: number) =>
    answerPg(
      db,
      { sessionId: item.sessionId, body, deliveryId: String(now), answeredBy: "owner", now },
      questionEffects(db, { now }),
    );
  const wait = (action: DeadlineAction) =>
    db.transaction((q) =>
      recordWaitSteps(
        q,
        {
          itemId: "a",
          reason: "capacity",
          line: "The runner is busy",
          lookAt: NOW + 50,
          deadlineAt: NOW + 100,
          atDeadline: action,
        },
        NOW,
      ),
    );
  const park = () =>
    enqueueJob(db, {
      queue: JOB_KIND.start,
      payload: { itemId: "a", version: item.version },
      now: NOW,
      runAt: NOW + 10000,
    });
  return { db, item, question, waits, answer, wait, park, queue };
}

test("a missing driver is reported until pickup is enabled for that state", async () => {
  const { db } = await setup();
  const first = await sweepLiveness(db, NOW);
  expect(first.counts.none).toBe(1);
  await sweepLiveness(db, NOW + WAIT_INTERVAL, { pickup: ["verifying"] });
  expect(await listJobs(db)).toEqual([]);
  await sweepLiveness(db, NOW + 2 * WAIT_INTERVAL, { pickup: ["queued"] });
  await sweepLiveness(db, NOW + 2 * WAIT_INTERVAL, { pickup: ["queued"] });
  expect(await listJobs(db)).toMatchObject([
    { queue: JOB_KIND.schedulerTick, runAt: NOW + 2 * WAIT_INTERVAL },
  ]);
});

test("started work without an open workflow run is reported with its key", async () => {
  const { db, queue } = await setup();
  for (const id of ["lost", "ended", "asked", "over"]) await queue(id);
  const state = (id: string, next: "proposed" | "merged") =>
    seed(db, (q) => q.orm.update(q.t.workItem).set({ state: next }).where(eq(q.t.workItem.id, id)));
  const runOf = (id: string) => (q: Q) => eq(q.t.workflowRun.itemId, id);
  await seed(
    db,
    ...["lost", "asked", "over"].map(
      (id) => (q: Q) => q.orm.delete(q.t.workflowRun).where(runOf(id)(q)),
    ),
    (q) =>
      q.orm
        .update(q.t.workflowRun)
        .set({ closed: "stopped", endedAt: NOW })
        .where(runOf("ended")(q)),
  );
  await state("asked", "proposed");
  await state("over", "merged");
  const faults: string[] = [];
  const journal = (line: string) => void faults.push(line);
  const { withoutRun } = await sweepLiveness(db, NOW, {
    closeout: { journal, cancel: async () => {} },
  });
  const keys = await Promise.all(
    ["lost", "ended"].map(async (id) => (await getWorkItem(db, id))!.key),
  );
  expect(withoutRun.toSorted()).toEqual(keys.toSorted());
  for (const key of keys)
    expect(faults.join("\n")).toContain(`${key} has started and has no workflow run.`);
});

test("look_at does not wake healthy work early and display clocks do not mask missing work", async () => {
  const { db } = await setup();
  await db.transaction((q) => recordWaitSteps(q, { itemId: "a", reason: "item_clock" }, NOW));
  expect((await sweepLiveness(db, NOW)).counts.none).toBe(1);
  await db.transaction((q) =>
    recordWaitSteps(q, { itemId: "a", reason: "capacity", lookAt: NOW + 100 }, NOW),
  );
  expect((await sweepLiveness(db, NOW + 99, { pickup: ["queued"] })).counts.wait).toBe(1);
  expect(await listJobs(db)).toEqual([]);
  await sweepLiveness(db, NOW + 100, { pickup: ["queued"] });
  expect(await listJobs(db)).toMatchObject([{ queue: JOB_KIND.schedulerTick }]);
});

test.each(["ask", "retry", "fail"] as const)(
  "a parked job respects %s once at the deadline",
  async (action) => {
    const { db, wait, park, question, waits, answer } = await setup();
    const job = await park();
    await wait(action);
    await sweepLiveness(db, NOW + 99);
    expect(await question()).toBeNull();
    expect(await getJob(db, job)).toMatchObject({ runAt: NOW + 10000, status: "pending" });
    await Promise.all([sweepLiveness(db, NOW + 100), sweepLiveness(db, NOW + 100)]);
    if (action === "retry") {
      expect(await getJob(db, job)).toMatchObject({ runAt: NOW + 100, status: "pending" });
      expect(await waits()).toEqual([]);
    } else if (action === "fail") {
      expect((await getWorkItem(db, "a"))!.state).toBe("failed");
      expect((await getJob(db, job))!.status).not.toBe("pending");
      expect(await waits()).toEqual([]);
    } else {
      const open = await question();
      expect(open?.body).toContain("The runner is busy");
      expect((await getWorkItem(db, "a"))!.state).toBe("queued");
      await sweepLiveness(db, NOW + 101);
      expect((await question())?.id).toBe(open!.id);
      await db.transaction((q) =>
        recordWaitSteps(q, { itemId: "a", reason: "capacity", line: "Still busy" }, NOW + 109),
      );
      expect((await answer("Keep waiting", NOW + 110)).status).toBe("answered");
      await sweepLiveness(db, NOW + 209);
      expect(await question()).toBeNull();
      await sweepLiveness(db, NOW + 210);
      expect((await question())?.id).not.toBe(open!.id);
      expect((await answer("Stop", NOW + 211)).status).toBe("answered");
      expect((await getWorkItem(db, "a"))!.state).toBe("cancelled");
      expect(await waits()).toEqual([]);
    }
  },
);

test("clearing a wait or leaving its state closes only its deadline question", async () => {
  const { db, question, wait, item } = await setup();
  await wait("ask");
  await sweepLiveness(db, NOW + 100);
  expect(await question()).not.toBeNull();
  await db.transaction((q) => clearWaitSteps(q, "a", "capacity", NOW + 101));
  expect(await question()).toBeNull();
  await wait("ask");
  await sweepLiveness(db, NOW + 102);
  const next = await askPg(
    db,
    { itemId: "a", runId: null, sessionId: item.sessionId },
    "agent",
    "Choose a task",
    { now: NOW + 103 },
  );
  await db.transaction((q) => applyWorkItemEventSteps(q, "a", "pause", { now: NOW + 104 }));
  expect((await question())?.id).toBe(next.question.id);
});

test("a shared outage asks once for the same owner and repository", async () => {
  const { db, queue } = await setup();
  await queue("b");
  await queue("c");
  for (const itemId of ["a", "b", "c"])
    await db.transaction((q) =>
      recordWaitSteps(
        q,
        {
          itemId,
          reason: "policy_outage",
          detail: { repository: itemId === "c" ? "other" : "repo" },
          deadlineAt: NOW + 100,
          atDeadline: "ask",
        },
        NOW,
      ),
    );
  await sweepLiveness(db, NOW + 100);
  const rows = await db.run((q) => listWaitsSteps(q));
  const ids = new Map(rows.map((r) => [r.itemId, r.questionId]));
  expect(ids.get("a")).toBeTruthy();
  expect(ids.get("b")).toBe(ids.get("a"));
  expect(ids.get("c")).not.toBe(ids.get("a"));
  await db.transaction((q) =>
    applyWorkCommandSteps(q, {
      type: "cancel",
      itemId: "a",
      source: "dashboard",
      requestedAt: NOW + 101,
    }),
  );
  await sweepLiveness(db, NOW + WAIT_INTERVAL);
  const next = await db.run((q) => openQuestionRowSteps(q, "session-b"));
  expect(next?.id).toBeTruthy();
  expect(next?.id).not.toBe(ids.get("a"));
  expect((await db.run((q) => listWaitsSteps(q, ["b"])))[0]?.questionId).toBe(next!.id);
});

test("a failure deadline wins over a simultaneous retry before any parked work wakes", async () => {
  const { db, wait, park } = await setup();
  const id = await park();
  await wait("retry");
  await db.transaction((q) =>
    recordWaitSteps(
      q,
      { itemId: "a", reason: "policy_outage", deadlineAt: NOW + 100, atDeadline: "fail" },
      NOW,
    ),
  );
  await sweepLiveness(db, NOW + 100);
  expect((await getWorkItem(db, "a"))?.state).toBe("failed");
  expect((await getJob(db, id))?.runAt).toBe(NOW + 10000);
});

test("a shared Stop cannot reach work that changed owner", async () => {
  const { db, queue, answer } = await setup();
  await queue("b");
  for (const itemId of ["a", "b"])
    await db.transaction((q) =>
      recordWaitSteps(
        q,
        {
          itemId,
          reason: "policy_outage",
          detail: { repository: "repo" },
          deadlineAt: NOW + 100,
          atDeadline: "ask",
        },
        NOW,
      ),
    );
  await sweepLiveness(db, NOW + 100);
  await db.transaction((q) =>
    q.exec(q.orm.update(q.t.workItem).set({ ownerUserId: null }).where(eq(q.t.workItem.id, "b"))),
  );
  expect((await answer("Stop", NOW + 110)).status).toBe("answered");
  expect((await getWorkItem(db, "a"))!.state).toBe("cancelled");
  expect((await getWorkItem(db, "b"))!.state).toBe("queued");
  await sweepLiveness(db, NOW + 111);
  expect(await db.run((q) => openQuestionRowSteps(q, "session-b"))).toBeTruthy();
});
