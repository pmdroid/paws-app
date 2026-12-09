import { afterEach, expect, test } from "bun:test";
import { FakeClock, JOB_KIND } from "../core";
import { tempStore } from "../../test/pglite";
import {
  accrueAwake,
  applyWorkItemEvent,
  beginImplementRun,
  claimNextJob,
  enqueueJob,
  getWorkItem,
  insertQueuedItem,
  listJobs,
  markRun,
  reachTimeLimit,
  recordAgentCloseout,
  type AgentCloseoutProgress,
} from "./index";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

const attempt = {
  head: "abc",
  id: "test",
  kind: "command",
  command: "bun test",
  attempt: 1,
  maxAttempts: 3,
};

const finished = (durationMs: number): Extract<AgentCloseoutProgress, { type: "finished" }> => ({
  type: "finished",
  ...attempt,
  state: "passed",
  exitCode: 0,
  timedOut: false,
  durationMs,
  stdout: "",
  stderr: "",
  truncated: false,
});

const MINUTE = 60_000;

async function runningItem(fixes = false, closeout = 0) {
  const { db, close } = await tempStore();
  closers.push(close);
  const clock = new FakeClock(1_000);
  const { id } = await insertQueuedItem(db, {
    sessionKey: "ses",
    limits: { implementation: 180 * MINUTE, fixes: fixes ? 60 * MINUTE : 0, closeout },
    now: clock.now(),
  });
  let { run } = await beginImplementRun(db, id, clock.now());
  if (fixes) {
    await applyWorkItemEvent(db, id, "restart", { kind: "restart", reason: "review" });
    ({ run } = await beginImplementRun(db, id, clock.now()));
  }
  await enqueueJob(db, { queue: JOB_KIND.resume, payload: { itemId: id }, now: clock.now() });
  await claimNextJob(db, { now: clock.now(), leaseMs: 500 * MINUTE, queues: [JOB_KIND.resume] });
  const accrue = () => accrueAwake(db, id, clock.mono(), clock.now());
  await accrue();
  const record = (progress: AgentCloseoutProgress) =>
    recordAgentCloseout(db, run.id, id, progress, clock.now(), clock.mono());
  const question = async () =>
    (await listJobs(db)).find((job) => job.queue === "item.ask")?.payload;
  return { clock, db, id, run, accrue, record, question };
}

test.each([false, true])(
  "in-turn check time is excluded from the agent stage with fixes=%s",
  async (fixes) => {
    const { clock, db, id, accrue, record, question } = await runningItem(fixes);
    clock.advance(10 * MINUTE);
    await record({ type: "started", ...attempt });
    clock.advance(190 * MINUTE);
    expect((await accrue()).item.closeoutMs).toBe(190 * MINUTE);
    clock.advance(10 * MINUTE);
    await record(finished(200 * MINUTE));
    expect(await getWorkItem(db, id)).toMatchObject({
      awakeMs: 210 * MINUTE,
      agentMs: 10 * MINUTE,
      implementMs: fixes ? 0 : 10 * MINUTE,
      fixMs: fixes ? 10 * MINUTE : 0,
      closeoutMs: 200 * MINUTE,
    });
    expect(await question()).toBeUndefined();
    clock.advance(5 * MINUTE);
    expect((await accrue()).item).toMatchObject({
      [fixes ? "fixMs" : "implementMs"]: 15 * MINUTE,
      closeoutMs: 200 * MINUTE,
    });
  },
);

test("a finish for another attempt leaves the check open until the run ends", async () => {
  const { clock, db, id, run, accrue, record } = await runningItem();
  await record({ type: "started", ...attempt });
  clock.advance(10 * MINUTE);
  await record({ ...finished(10 * MINUTE), attempt: 2 });
  clock.advance(5 * MINUTE);
  expect((await accrue()).item.closeoutMs).toBe(15 * MINUTE);
  await markRun(db, run.id, "ended", clock.now());
  clock.advance(5 * MINUTE);
  expect((await accrue()).item).toMatchObject({
    closeoutMs: 15 * MINUTE,
    implementMs: 5 * MINUTE,
  });
});

test("the Closeout limit applies during the check and names the counted stage", async () => {
  const { clock, db, id, record, question } = await runningItem(false, 20 * MINUTE);
  clock.advance(10 * MINUTE);
  await record({ type: "started", ...attempt });
  clock.advance(20 * MINUTE);
  expect(await reachTimeLimit(db, id, clock.mono(), clock.now())).toMatchObject({
    asked: true,
    stopAgent: true,
    item: { implementMs: 10 * MINUTE, closeoutMs: 20 * MINUTE, awakeMs: 30 * MINUTE },
  });
  expect(await question()).toMatchObject({
    reason: "time_limit_in_turn_closeout",
    body: expect.stringContaining("Counted: implementation 10 min, Closeout 20 min."),
  });
});
