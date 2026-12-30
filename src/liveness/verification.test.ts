import { expect, onTestFinished, test } from "bun:test";
import { FakeClock, JOB_KIND } from "../core";
import {
  applyWorkItemEvent,
  beginImplementRun,
  claimNextJob,
  startUsagePause,
  clearUsagePausesSteps,
  enqueueJob,
  recoverOnStartup,
  closeoutWaitSteps,
  getWorkItem,
  insertQueuedItem,
  insertVisualReviewRowSteps,
  listJobs,
  listWaitsSteps,
  openQuestionRowSteps,
  saveCheckpoint,
} from "../db";
import { currentPhasesForItemsSteps } from "../item-phase";
import { waitForMergeTurn, waitForRunnerSlot, questionEffects } from "../loop";
import { answerPg, askPg } from "../../test/questions";
import { tempStore } from "../../test/pglite";
import { sweepLiveness } from "./sweep";

const minute = 60_000;

async function setup() {
  const { db, close } = await tempStore();
  onTestFinished(close);
  const clock = new FakeClock(1_800_000_000_000);
  const id = "verify";
  await insertQueuedItem(db, { id, sessionKey: id, now: clock.now() });
  await beginImplementRun(db, id, clock.now());
  await applyWorkItemEvent(db, id, "turn_ended", { now: clock.now() });
  await saveCheckpoint(db, id, { phase: "verifying", baseSha: "base", wipCommit: "head" });
  const item = (await getWorkItem(db, id))!;
  const question = () => db.run((q) => openQuestionRowSteps(q, id));
  const sweep = () => sweepLiveness(db, clock.now(), { pickup: ["verifying"] });
  const wait = (reason: Parameters<typeof closeoutWaitSteps>[2]) =>
    db.transaction((q) => closeoutWaitSteps(q, id, reason, clock.now()));
  return { db, clock, id, item, question, sweep, wait };
}

test.each([
  ["account_concurrency_limit", 60],
  ["model_not_offered", 60],
  ["verification_runner_fault", 60],
  ["no_free_capacity", 240],
  ["no_runner", 20],
  ["check_hold", 120],
  ["github_missing", 60],
  ["github_unavailable", 60],
] as const)(
  "verification wait %s asks once at %i minutes and renews on Keep waiting",
  async (reason, minutes) => {
    const { db, clock, id, question, sweep, wait } = await setup();
    const saved = await wait({ reason });
    const phase = await db.run((q) =>
      currentPhasesForItemsSteps(q, [id], clock.now(), {
        kind: "dashboard",
        workspaceId: null,
        runnerNames: "all",
        issues: "all",
        accessDetail: true,
      }),
    );
    expect(phase.get(id)?.currentPhase).toMatchObject({
      kind: "waiting",
      code: reason,
      text: saved!.line,
    });
    clock.advance(minutes * minute - 1);
    await wait({ reason });
    await sweep();
    expect(await question()).toBeNull();
    clock.advance(1);
    await sweep();
    const asked = (await question())!;
    expect(asked.body).toContain(saved!.line);
    expect(asked.body).not.toContain("Closeout stalled");
    await sweep();
    expect((await question())?.id).toBe(asked.id);
    await answerPg(
      db,
      {
        sessionId: id,
        deliveryId: "again",
        body: "Keep waiting",
        answeredBy: "owner",
        now: clock.now(),
      },
      questionEffects(db, { now: clock.now() }),
    );
    expect(await db.run((q) => listWaitsSteps(q, [id]))).toMatchObject([
      { deadlineAt: clock.now() + minutes * minute },
    ]);
    clock.advance(minutes * minute - 1);
    await wait(null);
    await sweep();
    expect(await question()).toBeNull();
  },
);

test("a visual review leaves unfinished checks eligible for pickup once", async () => {
  const { db, clock, item, question, sweep } = await setup();
  const { question: open } = await askPg(
    db,
    { itemId: item.id, sessionId: item.sessionId, runId: item.currentRunId },
    "visual-review",
    "Approve?",
    { now: clock.now() },
  );
  await db.run((q) =>
    insertVisualReviewRowSteps(q, {
      itemId: item.id,
      questionId: open.id,
      checkId: "proof",
      evidenceIds: [],
      createdAt: clock.now(),
    }),
  );
  clock.advance(6 * minute);
  await sweep();
  await sweep();
  expect((await question())?.id).toBe(open.id);
  expect((await listJobs(db)).filter((j) => j.queue === JOB_KIND.reverify)).toHaveLength(1);
});

test.each([
  "verification_runner_fault",
  "model_not_offered",
  "no_free_capacity",
  "github_unavailable",
] as const)("a parked reverify keeps its %s deadline and job across startup", async (reason) => {
  const { db, id, clock } = await setup();
  const key = await enqueueJob(db, {
    queue: JOB_KIND.reverify,
    payload: { itemId: id },
    now: clock.now(),
  });
  const job = (await claimNextJob(db, {
    queues: [JOB_KIND.reverify],
    now: clock.now(),
    leaseMs: minute,
  }))!;
  const result =
    reason === "github_unavailable"
      ? await waitForMergeTurn(db, job, clock.now(), 5 * minute, reason)
      : await waitForRunnerSlot(db, job, clock.now(), 5 * minute, {
          since: clock.now(),
          attempt: 0,
          runnerIds: reason === "no_free_capacity" ? ["busy"] : [],
          runnerFault: reason === "verification_runner_fault",
          ...(reason === "model_not_offered" ? { reason: "model unavailable" } : {}),
        });
  expect(result).toBe("parked");
  const read = () => db.run((q) => listWaitsSteps(q, [id]));
  const before = await read();
  expect(before).toMatchObject([{ reason, lookAt: clock.now() + 5 * minute }]);
  clock.advance(3 * minute);
  await recoverOnStartup(db, clock.now());
  expect(await read()).toEqual(before);
  expect(
    (await listJobs(db))
      .filter((j) => j.status === "pending" && j.queue === JOB_KIND.reverify)
      .map((j) => j.id),
  ).toEqual([key]);
});

test.each(["capacity", "usage"])(
  "a long %s wait pauses the quiet budget without resetting the time already spent",
  async (kind) => {
    const { db, clock, wait, question, item, id } = await setup();
    const sweep = () =>
      sweepLiveness(db, clock.now(), {
        closeout: {
          cancel: async () => {},
          journal: () => {},
          limits: async () => ({ closeout_quiet_minutes: 30 }),
        },
      });
    clock.advance(10 * minute);
    if (kind === "usage") {
      await startUsagePause(
        db,
        {
          itemId: id,
          runId: item.currentRunId!,
          agent: "codex",
          runnerId: null,
          resetsAt: null,
          pausedAt: clock.now(),
          resumeAt: clock.now() + 100 * minute,
        },
        clock.mono(),
      );
      await db.run(clearUsagePausesSteps);
      clock.advance(100 * minute - 1);
      await sweep();
      expect(await question()).toBeNull();
      clock.advance(1);
    } else {
      await wait({ reason: "no_free_capacity" });
      clock.advance(100 * minute);
    }
    await sweep();
    expect(await question()).toBeNull();
    await wait(null);
    clock.advance(20 * minute - 1);
    await sweep();
    expect(await question()).toBeNull();
    clock.advance(1);
    await sweep();
    expect((await question())?.reason).toBe("closeout_quiet");
  },
);

test("a sibling waiting for ownership cannot replace the task runner's deadline", async () => {
  const { db, clock, id, wait, sweep, question } = await setup();
  const runner = await wait({ reason: "task_runner" });
  clock.advance(29 * minute);
  await wait({ reason: "verification_owner" });
  expect(await db.run((q) => listWaitsSteps(q, [id]))).toEqual([runner!]);
  await sweep();
  expect(await question()).toBeNull();
  clock.advance(minute);
  await sweep();
  expect(await question()).toMatchObject({ kind: "runner-wait" });
});

test("a GitHub wait can ask even when reading repository limits would fail", async () => {
  const { db, clock, wait, question } = await setup();
  const saved = await wait({ reason: "github_unavailable" });
  clock.advance(60 * minute);
  await sweepLiveness(db, clock.now(), {
    pickup: ["verifying"],
    closeout: {
      cancel: async () => {},
      journal: () => {},
      limits: async () => {
        throw new Error("GitHub is unavailable");
      },
    },
  });
  expect((await question())?.body).toContain(saved!.line);
});

test("a reviewer that is still out of quota keeps the next reset after a retry", async () => {
  const { db, clock, id, wait, question, sweep } = await setup();
  await wait({ reason: "quota_cooldown", deadlineAt: clock.now() + minute });
  clock.advance(minute);
  const deadlineAt = clock.now() + 15 * minute;
  await wait({ reason: "quota_cooldown", deadlineAt });
  await sweep();
  expect(await db.run((q) => listWaitsSteps(q, [id]))).toMatchObject([
    { reason: "quota_cooldown", deadlineAt },
  ]);
  expect(await question()).toBeNull();
});
