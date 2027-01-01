import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { JOB_KIND, RETRY_NEW_VM } from "../src/core";
import {
  claimNextJobSteps,
  completeJob,
  enqueueJob,
  getCloseoutProgress,
  handOverCloseoutSteps,
  keepWaitingSteps,
  keepVerifyReceiptSteps,
  latestItemIssueVmSteps,
  listJobs,
  listWaitsSteps,
  openQuestionRowSteps,
  saveCheckpoint,
  upsertCloseoutStep,
  wakeWaitingJobSteps,
  verifyReceiptSteps,
  type Job,
} from "../src/db";
import { sweepLiveness } from "../src/liveness";
import { questionEffects, runnerWaitQuestionSteps } from "../src/loop";
import { keepForRunnerAnswerSteps } from "../src/loop/closeout-runner-wait";
import type { RunnerAsk } from "../src/executions";
import { seed } from "./pglite-fixtures";
import { answerPg } from "./questions";
import { seedWork } from "./runner-rows";
import { postedTexts } from "./start-work";
import { BASE, HEAD, scan, workExecutionFixture } from "./work-execution-fixture";

type Fixture = Awaited<ReturnType<typeof workExecutionFixture>>;
const open: Fixture[] = [];
const MINUTE = 60_000;
const PAUSED = "Waiting: the issue VM's runner is paused.";

afterEach(async () => {
  for (const f of open.splice(0)) await f.close();
});

const claimTurn = ({ db, clock }: Fixture, workerId: string) =>
  db.run((q) =>
    claimNextJobSteps(q, {
      ...{ now: clock.now(), queues: [JOB_KIND.resume], leaseMs: MINUTE, workerId },
    }),
  );

const nextLook = ({ db, clock }: Fixture) =>
  db.run((q) =>
    claimNextJobSteps(q, {
      ...{ now: clock.now(), queues: [JOB_KIND.reverify], leaseMs: MINUTE, workerId: "look" },
    }),
  );

const keepWaiting = ({ db, clock }: Fixture, job: Job) =>
  db.transaction((q) => keepWaitingSteps(q, job, clock.now()));

const handed = ({ item, clock }: Fixture, id: string) =>
  [item, { executions: [id], payload: {} }, clock.now()] as const;

/* Why: Closeout asked for a command and gave its job up. Only the database knows that it waits. */
async function waiting(input: RunnerAsk = { command: scan }) {
  const f = await workExecutionFixture();
  open.push(f);
  const { db, clock, item } = f;
  await saveCheckpoint(db, item.id, { phase: "verifying", baseSha: "", wipCommit: HEAD });
  const runner = (set: { status?: "active" | "paused"; lastSeenAt?: number; revokedAt?: number }) =>
    seed(db, (q) => q.orm.update(q.t.runner).set(set).where(eq(q.t.runner.id, f.runnerId)));
  await runner({ status: "paused" });
  const id = await f.ask(0, { input });
  await enqueueJob(db, { queue: JOB_KIND.resume, payload: { itemId: item.id }, now: clock.now() });
  const turn = (await claimTurn(f, "turn"))!;
  await db.transaction((q) => handOverCloseoutSteps(q, turn, ...handed(f, id)));
  await completeJob(db, turn);
  const seen = () => runner({ lastSeenAt: clock.now() });
  /* Why: What the control planes do while time goes by. */
  const pass = async (minutes: number) => {
    for (let gone = 0; gone < minutes; gone++) {
      clock.advance(MINUTE);
      await seen();
      await f.main.pass();
      await sweepLiveness(db, clock.now(), { pickup: ["verifying"] });
    }
  };
  const question = () => db.run((q) => openQuestionRowSteps(q, item.sessionKey!));
  const answer = async (body: string) =>
    answerPg(
      db,
      {
        ...{ sessionId: item.sessionKey!, deliveryId: `${clock.now()}`, body },
        ...{ answeredBy: f.userId, now: clock.now() },
      },
      questionEffects(db, { now: clock.now() }),
    );
  const line = async () =>
    (await db.run((q) => listWaitsSteps(q, [item.id]))).find(
      ({ reason }) => reason === "task_runner",
    )?.line;
  const notes = async () => (await postedTexts(db)).filter(({ body }) => body === PAUSED).length;
  /* Why: Closeout's own job looks every five minutes. Here it finds an open question. */
  const look = () =>
    db.transaction(function* (q) {
      const job = yield* claimNextJobSteps(q, {
        ...{ now: clock.now(), queues: [JOB_KIND.reverify], leaseMs: 30_000, workerId: "look" },
      });
      return job && (yield* keepForRunnerAnswerSteps(q, job, clock.now()));
    });
  const due = async () =>
    (await listJobs(db)).filter(
      (job) =>
        job.queue === JOB_KIND.reverify && job.status === "pending" && job.runAt <= clock.now(),
    ).length;
  await f.main.pass();
  return { ...f, id, runner, seen, pass, question, answer, line, notes, look, due };
}

test("only the job that has the agent's turn hands its Closeout over", async () => {
  const f = await workExecutionFixture();
  open.push(f);
  const id = await f.ask(0);
  await enqueueJob(f.db, {
    ...{ queue: JOB_KIND.resume, payload: { itemId: f.item.id }, now: f.clock.now() },
  });
  const lost = (await claimTurn(f, "one"))!;
  f.clock.advance(2 * MINUTE);
  const holds = (await claimTurn(f, "two"))!;
  const handOver = (job: Job) =>
    f.db.transaction((q) => handOverCloseoutSteps(q, job, ...handed(f, id)));
  expect(await handOver(holds)).toBe(true);
  expect(await handOver(lost)).toBe(false);
  const jobs = await listJobs(f.db);
  expect(jobs.filter(({ queue }) => queue === JOB_KIND.reverify)).toHaveLength(1);
});

test("a look while the command still runs leaves the steps alone and looks again in five minutes", async () => {
  const f = await waiting();
  const startedAt = f.clock.now();
  await upsertCloseoutStep(
    f.db,
    f.item.id,
    { taskId: f.item.id, base: BASE, head: HEAD, policyDigest: "sha256:p", policyPath: null },
    {
      cause: "progress",
      ...{ id: "test", kind: "command", state: "running", command: "bun test", detail: null },
      ...{ attempt: 1, timeoutSeconds: 3000, startedAt, finishedAt: null, exitCode: null },
      ...{ timedOut: false, timeoutReason: null, truncated: false, logPath: null },
      ...{ evidencePath: null, findings: null, ordinal: 0 },
    },
    startedAt,
  );
  const before = await getCloseoutProgress(f.db, f.item.id, HEAD);
  await f.runner({ status: "active" });
  await f.pass(1);
  expect((await f.read(f.id)).state).toBe("away");

  for (let looks = 0; looks < 3; looks++) {
    f.clock.advance(5 * MINUTE);
    await f.seen();
    const job = (await nextLook(f))!;
    expect(await keepWaiting(f, job)).toBe(true);
    expect((await listJobs(f.db)).find(({ id }) => id === job.id)).toMatchObject({
      status: "pending",
      runAt: f.clock.now() + 5 * MINUTE,
    });
    expect(await nextLook(f)).toBeNull();
  }
  expect(await getCloseoutProgress(f.db, f.item.id, HEAD)).toEqual(before);
});

test("Closeout goes on once something woke it, its command ended or no command is out", async () => {
  const f = await waiting();
  f.clock.advance(5 * MINUTE);
  const stuck = (await nextLook(f))!;
  expect((await f.read(f.id)).state).toBe("waiting");
  expect(await keepWaiting(f, stuck)).toBe(false);

  const woken = await waiting();
  await woken.runner({ status: "active" });
  await woken.pass(1);
  await woken.db.transaction((q) => wakeWaitingJobSteps(q, woken.id, woken.clock.now()));
  expect((await woken.read(woken.id)).state).toBe("away");
  expect(await keepWaiting(woken, (await nextLook(woken))!)).toBe(false);

  const ended = await waiting();
  await ended.runner({ status: "active" });
  await ended.pass(1);
  await seed(ended.db, (q) =>
    q.orm.update(q.t.execution).set({ state: "done", endedAt: ended.clock.now() }),
  );
  ended.clock.advance(5 * MINUTE);
  expect(await keepWaiting(ended, (await nextLook(ended))!)).toBe(false);
});

for (const [kind, input] of [
  ["a tool", { command: scan }],
  ["the repository's checks", { command: scan, room: { need: null } }],
] as const)
  test(`${kind} waits for a paused runner, asks after thirty minutes and goes on when it is back`, async () => {
    const f = await waiting(input);
    expect((await f.read(f.id)).state).toBe("waiting");
    expect(await f.line()).toBe(PAUSED);
    await f.pass(29);
    expect(await f.question()).toBeNull();
    expect(await f.commands()).toEqual([]);
    await f.pass(2);
    const asked = (await f.question())!;
    expect(asked.body).toContain("The issue VM's runner has been unavailable for 30 minutes");
    expect(asked.body).toContain(HEAD.slice(0, 8));
    expect(JSON.parse(asked.options!)).toEqual([RETRY_NEW_VM, "Keep waiting"]);
    expect((await f.current()).state).toBe("awaiting_input");
    expect(await f.look()).toBe(true);
    expect(await f.due()).toBe(0);

    await f.answer("Keep waiting");
    expect((await f.current()).state).toBe("verifying");
    await f.pass(29);
    expect(await f.question()).toBeNull();
    await f.pass(3);
    expect((await f.question())?.id).not.toBe(asked.id);
    expect(await f.question()).not.toBeNull();
    expect(await f.notes()).toBe(1);

    await f.runner({ status: "active" });
    await f.pass(1);
    expect((await f.read(f.id)).state).toBe("away");
    expect(await f.question()).toBeNull();
    expect((await f.current()).state).toBe("verifying");
    expect(await f.line()).toBeUndefined();
    expect(await f.due()).toBe(1);
  });

test("to keep waiting for the runner runs no failed check again", async () => {
  const f = await waiting();
  const receipt = { key: JSON.stringify({ itemId: "shop" }), verdict: { kind: "fail" } };
  await f.db.run((q) => keepVerifyReceiptSteps(q, f.item.id, "binding", receipt, f.clock.now()));
  await f.pass(31);
  await f.answer("Keep waiting");
  expect((await f.current()).state).toBe("verifying");
  expect(await f.db.run((q) => verifyReceiptSteps(q, f.item.id, "binding"))).toEqual(receipt);
});

test("a runner that is back right before the deadline needs no question", async () => {
  const f = await waiting();
  await f.pass(29);
  await f.runner({ status: "active" });
  await f.pass(1);
  expect((await f.read(f.id)).state).toBe("away");
  await f.pass(5);
  expect(await f.question()).toBeNull();
});

test("another reason for the wait doesn't start the thirty minutes again", async () => {
  const f = await waiting();
  await f.pass(29);
  await f.runner({ revokedAt: f.clock.now() });
  f.clock.advance(10_000);
  await f.seen();
  await f.main.pass();
  expect(await f.line()).toBe("Waiting: the issue VM's runner was removed.");
  await f.pass(2);
  expect((await f.question())?.body).toContain("The issue VM's runner has been unavailable");
});

test("a new VM is asked for on the answer, and the old one holds nothing up", async () => {
  const f = await waiting();
  await seedWork(f.db, f.run.id, f.runnerId, {
    ...{ workspaceId: f.workspaceId, leaseUntil: f.clock.now(), endedAt: f.clock.now() },
  });
  await f.pass(31);
  expect(await f.question()).not.toBeNull();
  await f.answer(RETRY_NEW_VM);
  expect((await f.db.run((q) => latestItemIssueVmSteps(q, f.item.id)))?.state).toBe("deleting");
  expect((await f.current()).state).toBe("verifying");
  expect(await f.due()).toBe(1);
  await seed(f.db, (q) => q.orm.update(q.t.issueVm).set({ state: "deleted" }));
  const next = await f.addRunner("next");
  await seed(f.db, (q) =>
    q.orm.insert(q.t.issueVm).values({
      ...{ id: "vm-next", workspaceId: f.workspaceId, itemId: f.item.id, memberUserId: f.userId },
      ...{ provider: "fixture", runnerId: next, state: "awake", createdAt: f.clock.now() },
      stateAt: f.clock.now(),
    }),
  );
  await seed(f.db, (q) =>
    q.orm
      .update(q.t.runner)
      .set({ lastSeenAt: f.clock.now() + 60 * MINUTE })
      .where(eq(q.t.runner.id, next)),
  );
  await f.pass(2);
  expect(await f.commands(next)).toHaveLength(1);
});

test("the question says so when the machine is there and only no runner has room", async () => {
  const f = await waiting();
  await f.runner({ status: "active" });
  await f.seen();
  const { body } = await f.db.run((q) => runnerWaitQuestionSteps(q, f.item.id, 30, f.clock.now()));
  expect(body).toContain("No runner had room for 30 minutes");
});

test.each([
  ["is created and has no runner yet", { state: "creating", operation: "create", runnerId: null }],
  ["is created and its agent is set up", { state: "creating", operation: "create" }],
  ["wakes and its runner is back already", { state: "asleep", operation: "wake" }],
  ["is looked at after a restart of Paws", { state: "unknown" }],
] as const)("a check waits while the VM of its work %s", async (_name, vm) => {
  const f = await workExecutionFixture();
  open.push(f);
  await seed(f.db, (q) => q.orm.update(q.t.issueVm).set(vm));
  const id = await f.ask(0);
  expect(await f.main.pass()).toBe(id);
  expect(await f.read(id)).toMatchObject({ state: "waiting", endedAt: null });

  const awake = { state: "awake", operation: null, runnerId: f.runnerId } as const;
  await seed(f.db, (q) => q.orm.update(q.t.issueVm).set(awake));
  f.clock.advance(10_000);
  expect(await f.main.pass()).toBe(id);
  expect(await f.read(id)).toMatchObject({ state: "away" });
});

test("a check whose VM is gone asks for a new one and runs there", async () => {
  const asked: string[] = [];
  const f = await workExecutionFixture(1, {}, async (itemId) => {
    asked.push(itemId);
    return "Waiting for its issue VM to be created";
  });
  open.push(f);
  await seed(f.db, (q) => q.orm.update(q.t.issueVm).set({ state: "deleted" }));
  const id = await f.ask(0);
  await f.main.pass();
  expect(await f.read(id)).toMatchObject({ state: "waiting" });
  expect(asked).toEqual([f.item.id]);

  const next = await f.addRunner("next");
  const at = f.clock.now();
  await seed(f.db, (q) =>
    q.orm.insert(q.t.issueVm).values({
      ...{ id: "vm-next", workspaceId: f.workspaceId, itemId: f.item.id, memberUserId: f.userId },
      ...{ provider: "fixture", runnerId: next, state: "awake", createdAt: at, stateAt: at },
    }),
  );
  f.clock.advance(10_000);
  await f.main.pass();
  expect(await f.read(id)).toMatchObject({ state: "away" });
  expect(await f.commands(next)).toHaveLength(1);
  expect(asked).toEqual([f.item.id]);
});

test("a check wakes the sleeping VM of its work and says that it waits for it", async () => {
  const asked: string[] = [];
  const f = await workExecutionFixture(1, {}, async (itemId) => {
    asked.push(itemId);
    return "Waiting for its issue VM to wake";
  });
  open.push(f);
  await seed(f.db, (q) => q.orm.update(q.t.issueVm).set({ state: "asleep" }));
  const id = await f.ask(0);
  await f.main.pass();
  expect(asked).toEqual([f.item.id]);
  expect(await f.read(id)).toMatchObject({ state: "waiting" });
  expect(await f.db.run((q) => listWaitsSteps(q, [f.item.id]))).toMatchObject([
    { reason: "task_runner", line: "Waiting for its issue VM to wake" },
  ]);

  await seed(f.db, (q) => q.orm.update(q.t.issueVm).set({ state: "awake" }));
  f.clock.advance(10_000);
  await f.main.pass();
  expect(await f.read(id)).toMatchObject({ state: "away" });
  expect(asked).toHaveLength(1);
});

test("a command that needs the files of the old VM doesn't wait for the new one", async () => {
  const f = await workExecutionFixture();
  open.push(f);
  await seed(f.db, (q) => q.orm.update(q.t.issueVm).set({ state: "deleted" }));
  const at = f.clock.now() + 1;
  await seed(f.db, (q) =>
    q.orm.insert(q.t.issueVm).values({
      ...{ id: "vm-next", workspaceId: f.workspaceId, itemId: f.item.id, memberUserId: f.userId },
      ...{ provider: "fixture", state: "creating", operation: "create" },
      ...{ createdAt: at, stateAt: at },
    }),
  );
  const id = await f.ask(0, { input: { command: scan, runnerId: f.runnerId } });
  await f.main.pass();
  expect((await f.read(id)).state).toBe("failed");
});

test("a command that needs the files of an earlier one doesn't move to a new VM", async () => {
  const asked: string[] = [];
  const f = await workExecutionFixture(1, {}, async (itemId) => {
    asked.push(itemId);
    return "Waiting for its issue VM to be created";
  });
  open.push(f);
  await seed(f.db, (q) => q.orm.update(q.t.issueVm).set({ state: "deleted" }));
  const id = await f.ask(0, { input: { command: scan, runnerId: f.runnerId } });
  await f.main.pass();
  expect((await f.read(id)).state).toBe("failed");
  expect(asked).toEqual([]);
});

test.each([
  ["creating", null, ["Keep waiting"]],
  ["deleted", null, ["Keep waiting"]],
  ["asleep", "wake", [RETRY_NEW_VM, "Keep waiting"]],
] as const)(
  "the question about a VM that is %s says that it isn't ready",
  async (state, operation, options) => {
    const f = await waiting();
    await f.runner({ status: "active" });
    await seed(f.db, (q) => q.orm.update(q.t.issueVm).set({ state, operation }));
    const asked = await f.db.run((q) => runnerWaitQuestionSteps(q, f.item.id, 30, f.clock.now()));
    expect(asked.body).toContain("The issue VM has not been ready for 30 minutes");
    expect(asked.options).toEqual([...options]);
  },
);
