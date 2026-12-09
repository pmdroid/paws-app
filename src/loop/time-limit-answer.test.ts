import { eq, sql } from "drizzle-orm";
import { askSteps } from "./operations";
import { afterEach, expect, test } from "bun:test";
import { FakeClock, JOB_KIND } from "../core";
import {
  accrueAwake,
  applyWorkItemEvent,
  beginImplementRun,
  bindInstance,
  claimNextJob,
  enqueueJob,
  getWorkItem,
  insertQueuedItem,
  listJobs,
  listOutbox,
  markCloseoutAccepted,
  PG_MIGRATIONS_FOLDER,
  reachTimeLimit,
  saveCheckpoint,
} from "../db";
import { answerSteps, findOpenQuestion } from "../questions";
import { questionEffects } from "./question-effects";
import { tempStore } from "../../test/pglite";

const open: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

const MINUTE = 60_000;

async function askedAtTimeLimit(pendingHandoff?: string) {
  const clock = new FakeClock(20_000);
  const { db, close } = await tempStore();
  open.push(close);
  const item = await insertQueuedItem(db, {
    id: "eng-7",
    sessionKey: "ses",
    limits: { fixes: 30 * MINUTE },
    now: clock.now(),
  });
  await beginImplementRun(db, item.id, clock.now());
  await applyWorkItemEvent(db, item.id, "turn_ended");
  await applyWorkItemEvent(db, item.id, "closeout_accepted");
  await markCloseoutAccepted(db, item.id, "accepted");
  await applyWorkItemEvent(db, item.id, "restart", { kind: "restart", reason: "review" });
  await applyWorkItemEvent(db, item.id, "dispatched");
  await saveCheckpoint(db, item.id, {
    phase: "running",
    baseSha: "base",
    wipCommit: "accepted",
  });
  if (pendingHandoff !== undefined)
    await enqueueJob(db, {
      queue: "run.resume",
      payload: { itemId: item.id, reason: "review", handoff: pendingHandoff },
      now: clock.now(),
    });
  await accrueAwake(db, item.id, clock.mono(), clock.now(), undefined, true);
  clock.advance(31 * MINUTE);
  expect((await accrueAwake(db, item.id, clock.mono(), clock.now(), undefined, true)).asked).toBe(
    true,
  );
  const request = (await listJobs(db)).find((job) => job.queue === "item.ask")!.payload as {
    body: string;
    options: string[];
  };
  const runId = (await getWorkItem(db, item.id))!.currentRunId;
  await db.transaction((q) =>
    askSteps(q, { itemId: item.id, runId, sessionId: "ses" }, "time-limit", request.body, {
      options: request.options,
      now: clock.now(),
    }),
  );
  return { clock, db, item };
}

async function askedBeforeAcceptance(state: "running" | "verifying") {
  const clock = new FakeClock(20_000);
  const { db, close } = await tempStore();
  open.push(close);
  const item = await insertQueuedItem(db, {
    id: "eng-8",
    sessionKey: "ses",
    maxAwakeMs: 30 * MINUTE,
    limits: { closeout: 30 * MINUTE },
    now: clock.now(),
  });
  await beginImplementRun(db, item.id, clock.now());
  await saveCheckpoint(db, item.id, { phase: state, baseSha: "base", wipCommit: "head" });
  const queue = state === "verifying" ? JOB_KIND.reverify : JOB_KIND.resume;
  if (state === "verifying") await applyWorkItemEvent(db, item.id, "turn_ended");
  await enqueueJob(db, { queue, payload: { itemId: item.id }, now: clock.now() });
  await claimNextJob(db, {
    now: clock.now(),
    leaseMs: 24 * 60 * MINUTE,
    queues: [queue],
  });
  await accrueAwake(db, item.id, clock.mono(), clock.now());
  clock.advance(31 * MINUTE);
  expect(await accrueAwake(db, item.id, clock.mono(), clock.now())).toMatchObject({
    capped: false,
    asked: true,
    stopAgent: true,
    item: { state },
  });
  expect((await listJobs(db)).find((job) => job.queue === queue)).toMatchObject({
    status: "cancelled",
    lastError: "time_limit",
  });
  const request = (await listJobs(db)).find((job) => job.queue === "item.ask")!.payload as {
    body: string;
    options: string[];
    reason: string;
  };
  const runId = (await getWorkItem(db, item.id))!.currentRunId;
  await db.transaction((q) =>
    askSteps(q, { itemId: item.id, runId, sessionId: "ses" }, "time-limit", request.body, {
      options: request.options,
      reason: request.reason,
      now: clock.now(),
    }),
  );
  return { clock, db, item };
}

async function reply(
  db: Awaited<ReturnType<typeof askedAtTimeLimit>>["db"],
  body: string,
  now: number,
) {
  return await db.transaction((q) =>
    answerSteps(
      q,
      { sessionId: "ses", deliveryId: `reply:${body}`, body, answeredBy: "pascal", now },
      questionEffects(db, { now }),
    ),
  );
}

test("Continue at the time limit starts a fresh budget and resumes it", async () => {
  const { clock, db, item } = await askedAtTimeLimit();
  expect((await reply(db, "Continue", clock.now())).status).toBe("answered");
  expect(await getWorkItem(db, item.id)).toMatchObject({
    state: "queued",
    fixMs: 0,
    maxAwakeMs: 3 * 60 * MINUTE,
  });
  const fresh = (await listOutbox(db)).filter((row) =>
    row.idempotencyKey.startsWith("fresh-budget:"),
  );
  expect(fresh.map((row) => row.payload)).toEqual([
    {
      sessionId: "ses",
      kind: "thought",
      body: "Starting on your request with a fresh 30-minute fixes time limit.",
    },
  ]);
  expect((await listJobs(db)).find((job) => job.queue === "run.resume")?.payload).toMatchObject({
    itemId: item.id,
    reason: "answer",
  });
  await accrueAwake(db, item.id, clock.mono(), clock.now());
  clock.advance(170 * MINUTE);
  expect(await accrueAwake(db, item.id, clock.mono(), clock.now())).toMatchObject({
    capped: false,
    item: { state: "queued" },
  });
});

test("Continue hands over a review the time limit cut off before the agent started it", async () => {
  const review = "@reviewer requested changes on pull request #12.\n\nRename the flag.";
  const { clock, db, item } = await askedAtTimeLimit(review);
  const question = (await findOpenQuestion(db, "ses"))!;
  expect(question.body).toContain("The agent had not started on the latest feedback yet");
  expect((await reply(db, "Continue", clock.now())).status).toBe("answered");
  const resumes = (await listJobs(db)).filter((job) => job.queue === "run.resume");
  expect(resumes.map((job) => job.status)).toEqual(["cancelled", "pending"]);
  const handoff = (resumes[1]!.payload as { handoff: string }).handoff;
  expect(handoff.startsWith(review)).toBe(true);
  expect(handoff).toContain("Answer: Continue");
  expect((await getWorkItem(db, item.id))?.state).toBe("queued");
});

test("Stop at the time limit ends the task and names the accepted branch", async () => {
  const { clock, db, item } = await askedAtTimeLimit();
  expect((await reply(db, "Stop", clock.now())).status).toBe("answered");
  expect((await getWorkItem(db, item.id))?.state).toBe("failed");
  expect((await listJobs(db)).some((job) => job.queue === "run.resume")).toBe(false);
  expect((await listOutbox(db)).at(-1)?.payload).toMatchObject({
    kind: "error",
    body: expect.stringMatching(
      /^Stopped at the time limit, as asked in Linear\. The accepted work is on branch `.+`\.$/,
    ),
  });
});

test("the time-limit question for accepted work offers Merge, Continue and Stop", async () => {
  const { db } = await askedAtTimeLimit();
  const question = (await findOpenQuestion(db, "ses"))!;
  expect(question.options).toEqual(["Merge the accepted work", "Continue", "Stop"]);
  expect(question.body).toContain("Stop ends the task without merging");
  expect(question.body).toContain("its pull request is not closed");
  expect(question.body).toContain("Continue starts the agent on a fresh fixes limit");
});

test("Merge the accepted work at the time limit goes to the merge queue without a turn", async () => {
  const { clock, db, item } = await askedAtTimeLimit();
  expect((await reply(db, "Merge the accepted work", clock.now())).status).toBe("answered");
  expect(await getWorkItem(db, item.id)).toMatchObject({ state: "merge_queue" });
  expect((await getWorkItem(db, item.id))?.checkpoint).toMatchObject({
    phase: "merge_queue",
    wipCommit: "accepted",
  });
  expect(
    (await listJobs(db)).some((job) => job.queue === "run.resume" && job.status === "pending"),
  ).toBe(false);
  expect(
    (await listJobs(db)).filter((job) => job.queue === "github.merge").map((job) => job.payload),
  ).toEqual([{ itemId: item.id, summary: "Closeout accepted.", head: "accepted" }]);
});

test("Continue with new instructions at the time limit starts a fresh budget", async () => {
  const { clock, db, item } = await askedAtTimeLimit();
  expect((await reply(db, "Continue, but fix the acme lint first", clock.now())).status).toBe(
    "answered",
  );
  expect(await getWorkItem(db, item.id)).toMatchObject({
    fixMs: 0,
    maxAwakeMs: 3 * 60 * MINUTE,
  });
  expect((await listOutbox(db)).some((row) => row.idempotencyKey.startsWith("fresh-budget:"))).toBe(
    true,
  );
});

for (const state of ["running", "verifying"] as const) {
  test(`a ${state} item without an accepted head asks Continue or Stop at the time limit`, async () => {
    const { db, item } = await askedBeforeAcceptance(state);
    expect(await getWorkItem(db, item.id)).toMatchObject({
      state: "awaiting_input",
      cancelRequested: false,
    });
    const question = (await findOpenQuestion(db, "ses"))!;
    expect(question.options).toEqual(["Continue", "Stop"]);
    expect(question.body).toStartWith(
      `${state === "running" ? "Implementation" : "Closeout"} reached its 30 min limit; continue or stop?`,
    );
    expect(question.body).not.toContain("accepted");
    expect(
      (await listOutbox(db)).some((row) => (row.payload as { kind?: string }).kind === "error"),
    ).toBe(false);
  });
}

test("Continue after the time limit stopped Closeout checks the same head again with a fresh budget", async () => {
  const { clock, db, item } = await askedBeforeAcceptance("verifying");
  expect((await reply(db, "Continue", clock.now())).status).toBe("answered");
  expect(await getWorkItem(db, item.id)).toMatchObject({
    state: "verifying",
    closeoutMs: 0,
    maxAwakeMs: 3 * 60 * MINUTE,
    checkpoint: { phase: "verifying", wipCommit: "head" },
  });
  expect(
    (await listJobs(db))
      .filter((job) => job.queue.startsWith("run.") || job.queue === "item.start")
      .map((job) => [job.queue, job.status]),
  ).toEqual([
    ["run.reverify", "cancelled"],
    ["run.reverify", "pending"],
  ]);
});

test("Continue resumes an item repaired by the migration across a process handoff", async () => {
  const { clock, db, item } = await askedBeforeAcceptance("running");
  const runId = (await getWorkItem(db, item.id))!.currentRunId;
  const repair = await Bun.file(`${PG_MIGRATIONS_FOLDER}/0120_clamp_awake_to_item_age.sql`).text();
  await db.transaction(function* (q) {
    yield* q.exec(
      q.orm
        .update(q.t.workItem)
        .set({
          createdAt: sql`floor(extract(epoch FROM current_timestamp) * 1000)::bigint - ${30 * MINUTE}`,
          implementMs: 226 * MINUTE,
        })
        .where(eq(q.t.workItem.id, item.id)),
    );
    yield* q.exec(q.orm.execute(sql.raw(repair)));
  });
  expect(await getWorkItem(db, item.id)).toMatchObject({
    implementMs: 30 * MINUTE,
    lastMonoMs: null,
    lastMonoInstance: null,
    lastWallMs: null,
  });
  expect((await reply(db, "Continue", clock.now())).status).toBe("answered");
  expect(await getWorkItem(db, item.id)).toMatchObject({
    state: "queued",
    implementMs: 0,
    maxAwakeMs: 3 * 60 * MINUTE,
  });
  expect(
    (await listJobs(db)).find((job) => job.queue === "run.resume" && job.status === "pending"),
  ).toMatchObject({ payload: { reason: "answer", runId, freshRun: true } });
  await applyWorkItemEvent(db, item.id, "dispatched");
  bindInstance(db, "web");
  await accrueAwake(db, item.id, clock.mono(), clock.now(), undefined, true);
  bindInstance(db, "worker");
  const worker = new FakeClock(226 * MINUTE);
  clock.advance(5_000);
  expect(await accrueAwake(db, item.id, worker.mono(), clock.now(), undefined, true)).toMatchObject(
    {
      capped: false,
      item: { state: "running", implementMs: 5_000 },
    },
  );
  expect((await listJobs(db)).filter((job) => job.queue === "item.ask")).toHaveLength(1);
});

test("a remote timeout asks at the counted time limit, and Continue starts a new run", async () => {
  const clock = new FakeClock(20_000);
  const { db, close } = await tempStore();
  open.push(close);
  const item = await insertQueuedItem(db, {
    id: "eng-9",
    sessionKey: "ses",
    now: clock.now(),
    limits: { implementation: 20 * MINUTE },
  });
  await beginImplementRun(db, item.id, clock.now());
  await enqueueJob(db, { queue: JOB_KIND.resume, payload: { itemId: item.id }, now: clock.now() });
  await claimNextJob(db, { now: clock.now(), leaseMs: 60 * MINUTE, queues: [JOB_KIND.resume] });
  await accrueAwake(db, item.id, clock.mono(), clock.now());
  clock.advance(20 * MINUTE);
  expect(await reachTimeLimit(db, item.id, clock.mono(), clock.now())).toMatchObject({
    asked: true,
    item: { state: "running", implementMs: 20 * MINUTE },
  });
  const request = (await listJobs(db)).find((job) => job.queue === "item.ask")!.payload as {
    kind: string;
    body: string;
    options: string[];
  };
  expect(request).toMatchObject({ kind: "time-limit", options: ["Continue", "Stop"] });
  const runId = (await getWorkItem(db, item.id))!.currentRunId;
  await db.transaction((q) =>
    askSteps(q, { itemId: item.id, runId, sessionId: "ses" }, "time-limit", request.body, {
      options: request.options,
      now: clock.now(),
    }),
  );
  expect((await getWorkItem(db, item.id))?.state).toBe("awaiting_input");
  expect((await findOpenQuestion(db, "ses"))?.kind).toBe("time-limit");
  expect((await reply(db, "Continue", clock.now())).status).toBe("answered");
  expect(await getWorkItem(db, item.id)).toMatchObject({ state: "queued", implementMs: 0 });
  expect(
    (await listJobs(db)).find((job) => job.queue === "run.resume" && job.status === "pending"),
  ).toMatchObject({ payload: { reason: "answer", runId, freshRun: true } });
});

test("Stop at the time limit without an accepted head names the branch with the work", async () => {
  const { clock, db, item } = await askedBeforeAcceptance("verifying");
  expect((await reply(db, "Stop", clock.now())).status).toBe("answered");
  expect((await getWorkItem(db, item.id))?.state).toBe("failed");
  expect((await listOutbox(db)).at(-1)?.payload).toMatchObject({
    kind: "error",
    body: expect.stringMatching(
      /^Stopped at the time limit, as asked in Linear\. The work is on branch `.+`\.$/,
    ),
  });
});
