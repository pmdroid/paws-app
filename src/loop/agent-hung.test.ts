import { afterEach, expect, test } from "bun:test";
import { FakeClock, HANG_ASK_AFTER, JOB_KIND, OUT_OF_MEMORY_REASON } from "../core";
import {
  beginImplementRun,
  consecutiveHangsSteps,
  getWorkItem,
  insertQueuedItem,
  listJobs,
  recordRunHangSteps,
  saveRunResult,
  type Db,
} from "../db";
import { findOpenQuestion } from "../questions";
import { askSteps } from "./operations";
import { questionEffects } from "./question-effects";
import { AGENT_HUNG_REASON, AGENT_HUNG_RETRY, AGENT_HUNG_STOP } from "./runner-wait";
import { seed } from "../../test/pglite-fixtures";
import { tempStore } from "../../test/pglite";
import { answerOpenSteps } from "../../test/questions";

const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

async function hungItem(clock: FakeClock) {
  const { db, close } = await tempStore();
  open.push(close);
  const item = await insertQueuedItem(db, { id: "acme-7", sessionKey: "ses", now: clock.now() });
  return { db, item };
}

function addRun(db: Db, itemId: string, id: string, at: number) {
  return seed(db, (q) =>
    q.orm.insert(q.t.run).values({
      id,
      itemId,
      kind: "implement",
      agent: "claude",
      status: "lost",
      createdAt: at,
      updatedAt: at,
    }),
  );
}

test("hang losses count across runs until a turn completes", async () => {
  const clock = new FakeClock(20_000);
  const { db, item } = await hungItem(clock);
  const hang = (runId: string) =>
    db.transaction((q) => recordRunHangSteps(q, runId, "runner-1", clock.now()));
  await addRun(db, item.id, "run-a", 1);
  await hang("run-a");
  expect((await hang("run-a"))?.count).toBe(2);
  await addRun(db, item.id, "run-b", 2);
  expect(await hang("run-b")).toEqual({
    count: HANG_ASK_AFTER,
    runIds: ["run-a", "run-b"],
    runnerId: "runner-1",
  });
  await addRun(db, item.id, "run-c", 3);
  await saveRunResult(db, "run-c", "Done.", clock.now());
  await addRun(db, item.id, "run-d", 4);
  expect(await hang("run-d")).toEqual({ count: 1, runIds: ["run-d"], runnerId: "runner-1" });
  expect(await db.run((q) => consecutiveHangsSteps(q, item.id))).toMatchObject({ count: 1 });
});

async function askHung(answer: string, reason = AGENT_HUNG_REASON) {
  const clock = new FakeClock(20_000);
  const { db, item } = await hungItem(clock);
  const { run } = await beginImplementRun(db, item.id, clock.now());
  await db.transaction((q) =>
    askSteps(q, { itemId: item.id, runId: run.id, sessionId: "ses" }, "runner-wait", "Hung.", {
      options: [AGENT_HUNG_RETRY, AGENT_HUNG_STOP],
      reason,
      now: clock.now(),
    }),
  );
  expect((await getWorkItem(db, item.id))?.state).toBe("awaiting_input");
  expect((await listJobs(db)).filter((job) => job.status === "pending")).toEqual([]);
  clock.advance(60_000);
  const outcome = await db.transaction((q) =>
    answerOpenSteps(
      q,
      {
        sessionId: "ses",
        deliveryId: "reply",
        body: answer,
        answeredBy: "pascal",
        now: clock.now(),
      },
      questionEffects(db, { now: clock.now() }),
    ),
  );
  expect(outcome.status).toBe("answered");
  return {
    state: (await getWorkItem(db, item.id))?.state,
    asked: await findOpenQuestion(db, "ses"),
    jobs: await listJobs(db),
  };
}

test("Retry on a hung agent restarts the item once", async () => {
  const { state, jobs } = await askHung(AGENT_HUNG_RETRY);
  expect(state).toBe("queued");
  expect(
    jobs.filter((job) => job.queue === JOB_KIND.resume && job.status === "pending"),
  ).toHaveLength(1);
});

test("Stop on a hung agent pauses the item", async () => {
  const { state, jobs } = await askHung(AGENT_HUNG_STOP);
  expect(state).toBe("paused");
  expect(jobs.filter((job) => job.status === "pending")).toEqual([]);
});

test("Retry here after the runner ran out of memory restarts the item once", async () => {
  const { state, jobs } = await askHung("Retry here", OUT_OF_MEMORY_REASON);
  expect(state).toBe("queued");
  expect(jobs.filter((job) => job.queue === JOB_KIND.resume)).toHaveLength(1);
});

test("Stop after the runner ran out of memory ends the item as stopped", async () => {
  const { state, jobs } = await askHung("Stop", OUT_OF_MEMORY_REASON);
  expect(state).toBe("failed");
  expect(jobs.filter((job) => job.status === "pending")).toEqual([]);
});

test("a reviewer model reply that matches no option asks again", async () => {
  const { state, asked } = await askHung("Which model?", "reviewer_model_conflict");
  expect(state).toBe("awaiting_input");
  expect(asked?.body).toStartWith("Reply with one of the options.");
});
