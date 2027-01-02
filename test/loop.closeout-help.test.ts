import { afterEach, expect, test } from "bun:test";
import { count, eq } from "drizzle-orm";
import { JOB_KIND } from "../src/core";
import {
  applyWorkItemEvent,
  beginImplementRun,
  getWorkItem,
  insertQueuedItem,
  listCloseoutRecoveries,
  listOpenQuestions,
  saveCheckpoint,
  saveCloseoutRecovery,
  type Db,
} from "../src/db";
import { formatEvidenceSummary } from "../src/closeout";
import { askCloseoutHelp, questionEffects, verifyAgainSteps } from "../src/loop";
import type { CloseoutHelpCheck } from "../src/loop/closeout-help";
import { recoveryOptions } from "../src/loop/closeout-recovery";
import { findOpenQuestion, getQuestion, handoffNote } from "../src/questions";
import { answerPg as answer, askPg as ask } from "./questions";
import { tempStore } from "./pglite";
import { workJobs } from "./pglite-fixtures";

const NOW = 1_700_000_000_000;

const stores: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of stores.splice(0)) await close();
});

async function parked() {
  const { db, close } = await tempStore();
  stores.push(close);
  const item = await insertQueuedItem(db, {
    id: "ENG-2",
    sessionKey: "ses_1",
    title: "Export rows",
  });
  const { run } = await beginImplementRun(db, item.id, NOW - 10);
  await applyWorkItemEvent(db, item.id, "blocking_question");
  await saveCheckpoint(db, item.id, {
    phase: "awaiting_input",
    baseSha: "base",
    wipCommit: "head",
  });
  return { db, asker: { itemId: item.id, runId: run.id, sessionId: "ses_1" } };
}

async function closeoutHelp() {
  const { db, asker } = await parked();
  const { question } = await ask(db, asker, "closeout-help", "Closeout needs your help.", {
    now: NOW,
  });
  await saveCloseoutRecovery(db, {
    questionId: question.id,
    taskId: "ENG-2",
    itemId: asker.itemId,
    base: "base",
    head: "head",
    policyDigest: "policy",
    failedChecks: ["test"],
    retryBaseline: ["test:1"],
    summary: "Closeout: rejected",
  });
  return { db, asker, question };
}

const reply = (body: string) => ({
  sessionId: "ses_1",
  deliveryId: "activity:ans",
  body,
  answeredBy: "pascal",
  now: NOW + 100,
});

const jobs = async (db: Db) =>
  (await workJobs(db)).map((job) => ({
    queue: job.queue,
    jobKey: job.jobKey,
    payload: job.payload,
  }));

test("a Closeout guidance answer resumes the agent with the Closeout summary", async () => {
  const { db, asker, question } = await closeoutHelp();
  await answer(db, reply("Create ok.txt"), questionEffects(db, { now: NOW + 100 }));
  expect((await getWorkItem(db, asker.itemId))?.state).toBe("queued");
  expect(await jobs(db)).toEqual([
    {
      queue: JOB_KIND.resume,
      jobKey: `closeout-guidance:${question.id}`,
      payload: {
        itemId: asker.itemId,
        runId: asker.runId,
        handoff: handoffNote({ question: "Closeout: rejected", answer: "Create ok.txt" }),
        reason: "answer",
      },
    },
  ]);
});

test("a /paws bypass reply is guidance: it restarts the agent and bypasses nothing", async () => {
  const { db, asker, question } = await closeoutHelp();
  const body = "/paws bypass test -- Known fixture failure";
  await answer(db, reply(body), questionEffects(db, { now: NOW + 100 }));
  expect((await getWorkItem(db, asker.itemId))?.state).toBe("queued");
  expect(await jobs(db)).toEqual([
    {
      queue: JOB_KIND.resume,
      jobKey: `closeout-guidance:${question.id}`,
      payload: {
        itemId: asker.itemId,
        runId: asker.runId,
        handoff: handoffNote({ question: "Closeout: rejected", answer: body }),
        reason: "answer",
      },
    },
  ]);
  expect(await recoveryOptions(db, asker.itemId)).toEqual({
    retryBaseline: ["test:1"],
    bypasses: [],
    rulesAllowedAt: [],
  });
});

const help = (summary: string) => ({
  itemId: "ENG-2",
  taskId: "ENG-2",
  base: "base",
  head: "head",
  policyDigest: "",
  failedChecks: [],
  retryBaseline: [],
  summary,
});

test("a Closeout stall asked while another question is open is delivered after its answer", async () => {
  const { db, asker } = await parked();
  const open = await ask(db, asker, "runner-wait", "Move or keep waiting?", { now: NOW });
  await askCloseoutHelp(db, "ses_1", help("Closeout: blocked\nMessage: stalled"), {
    now: NOW + 1,
  });
  const queued = (await listCloseoutRecoveries(db, asker.itemId))[0]!;
  expect(await getQuestion(db, queued.questionId)).toMatchObject({
    kind: "closeout-help",
    status: "queued",
  });
  expect((await listOpenQuestions(db)).map((payload) => payload.id)).toEqual([open.question.id]);

  await answer(db, reply("Keep waiting"), questionEffects(db, { now: NOW + 100 }));

  expect((await findOpenQuestion(db, "ses_1"))?.id).toBe(queued.questionId);
  expect((await listOpenQuestions(db)).at(-1)?.body).toContain("Closeout needs your help.");
});

test("a policy field this Paws does not know asks for a Paws update", async () => {
  const { db } = await parked();
  await askCloseoutHelp(
    db,
    "ses_1",
    help(
      "Closeout: blocked\nMessage: .agents/closeout.yaml: /profiles/docs must NOT have additional properties ('until' was unexpected)",
    ),
    { now: NOW, unsupportedField: "until" },
  );
  expect((await listOpenQuestions(db))[0]?.body).toContain(
    "The Closeout policy on origin/main uses `until`, which this version of Paws does not support. Update Paws, then reply retry.",
  );
});

test("other blocked policies keep the usual Closeout question", async () => {
  const { db } = await parked();
  await askCloseoutHelp(db, "ses_1", help("Closeout: blocked\nMessage: invalid YAML"), {
    now: NOW,
  });
  expect((await listOpenQuestions(db))[0]?.body).not.toContain("Update Paws");
  expect((await listOpenQuestions(db))[0]?.body).toContain("Reply with guidance");
});

test("the Closeout help question names the task as its Linear identifier", async () => {
  const { db } = await parked();
  const pathId = "PAS-367-01M5NDWPQZ0JQ91E1MFMVEY6EP";
  const summary = formatEvidenceSummary({
    outcome: "exhausted",
    taskId: pathId,
    taskLabel: "PAS-367",
    base: "base",
    head: "head",
    fixAttempts: 3,
    evaluations: 4,
    exitCode: 1,
    decision: null,
  });
  await askCloseoutHelp(db, "ses_1", { ...help(summary), taskId: pathId }, { now: NOW });
  const body = (await listOpenQuestions(db))[0]?.body ?? "";
  expect(body).toContain("Task: PAS-367\n");
  expect(body).not.toContain("01M5NDWPQZ0JQ91E1MFMVEY6EP");
});

test("a CI help answer resumes the agent with the handoff", async () => {
  const { db, asker } = await parked();
  const { question } = await ask(db, asker, "ci-help", "CI failed on the pull request.", {
    now: NOW,
  });
  await answer(db, reply("Fix the flaky test"), questionEffects(db, { now: NOW + 100 }));
  expect((await getWorkItem(db, asker.itemId))?.state).toBe("queued");
  expect((await jobs(db)).map((job) => job.jobKey)).toEqual([`resume:answer:${question.id}`]);
});

const blocked = {
  ...help("Closeout: blocked\nMessage: .agents/closeout.yaml could not be read"),
  retryBaseline: ["test:1"],
};

async function askedAbout(checks: CloseoutHelpCheck[], reason = "blocked_check") {
  const { db, asker } = await parked();
  await askCloseoutHelp(db, "ses_1", blocked, { now: NOW, reason, checks });
  const question = (await getQuestion(
    db,
    (await listCloseoutRecoveries(db, asker.itemId))[0]!.questionId,
  ))!;
  return { db, asker, question };
}

const runs = async (db: Db) =>
  (await db.run((q) => q.one(q.orm.select({ n: count() }).from(q.t.run))))?.n;

for (const body of ["Retry Closeout", "  RETRY "])
  test(`${JSON.stringify(body)} on a question blocked on an unreadable policy re-verifies the head without the agent`, async () => {
    const { db, asker, question } = await askedAbout([]);
    const parkedAt = (await getWorkItem(db, asker.itemId))!.checkpoint!;
    await saveCheckpoint(db, asker.itemId, { ...parkedAt, localTestHead: "head" });
    expect(question.options).toEqual(["Retry Closeout"]);
    expect((await listOpenQuestions(db))[0]?.body).toContain(
      "Choose Retry Closeout, or reply retry",
    );
    await answer(db, reply(body), questionEffects(db, { now: NOW + 100 }));
    const retried = await getWorkItem(db, asker.itemId);
    expect(retried?.state).toBe("verifying");
    expect(retried?.checkpoint).toEqual({ ...parkedAt, phase: "verifying" });
    expect(await jobs(db)).toEqual([
      {
        queue: JOB_KIND.reverify,
        jobKey: `retry-closeout:${question.id}`,
        payload: { itemId: asker.itemId, retry: true },
      },
    ]);
    expect(await runs(db)).toBe(1);
    expect(await getQuestion(db, question.id)).toMatchObject({
      answer: "Retry Closeout",
      answeredBy: "pascal",
    });
    expect((await recoveryOptions(db, asker.itemId)).retryBaseline).toEqual([]);
  });

test("a longer reply to that question is guidance and restarts the agent with it", async () => {
  const { db, asker, question } = await askedAbout([
    {
      ...{ id: "test", kind: "command", state: "failed" },
      ...{ message: "command timed out", code: "timed_out" },
    },
  ]);
  expect(question.options).toEqual(["Retry Closeout"]);
  await answer(db, reply("retry, but also fix X"), questionEffects(db, { now: NOW + 100 }));
  expect((await getWorkItem(db, asker.itemId))?.state).toBe("queued");
  expect(await jobs(db)).toMatchObject([
    {
      queue: JOB_KIND.resume,
      jobKey: `closeout-guidance:${question.id}`,
      payload: {
        handoff: handoffNote({ question: blocked.summary, answer: "retry, but also fix X" }),
      },
    },
  ]);
});

test("a check failing on the code offers no Retry Closeout, and retry restarts the agent", async () => {
  const { db, asker, question } = await askedAbout([
    { id: "setup", kind: "setup", state: "failed", message: "setup exited 1" },
    { id: "test", kind: "command", state: "failed", message: "command exited 1" },
  ]);
  expect(question.options).toEqual([]);
  expect((await listOpenQuestions(db))[0]?.body).not.toContain("Retry Closeout");
  await answer(db, reply("retry"), questionEffects(db, { now: NOW + 100 }));
  expect((await getWorkItem(db, asker.itemId))?.state).toBe("queued");
  expect((await jobs(db)).map((job) => job.jobKey)).toEqual([`closeout-guidance:${question.id}`]);
});

test("only the code of a check offers Retry Closeout, whatever its output says", async () => {
  const options = async (code?: "timed_out" | "not_started") =>
    (
      await askedAbout([
        {
          ...{ id: "test", kind: "command", state: "failed", ...(code ? { code } : {}) },
          message: code ? "Zzyzx" : "command exited 1\nThe request timed out and could not start.",
        },
      ])
    ).question.options;
  expect(await options()).toEqual([]);
  expect(await options("timed_out")).toEqual(["Retry Closeout"]);
  expect(await options("not_started")).toEqual(["Retry Closeout"]);
});

test("blocking review findings offer no Retry Closeout", async () => {
  const { question } = await askedAbout([
    { id: "independent-review", kind: "review", state: "failed", message: "finding at P1" },
  ]);
  expect(question.options).toEqual([]);
});

test("evidence waiting for a visual review offers no Retry Closeout", async () => {
  const { question } = await askedAbout([
    {
      id: "visual-proof",
      kind: "evidence",
      state: "missing",
      message: "waiting for a visual review",
    },
  ]);
  expect(question.options).toEqual([]);
});

test("a spent Closeout retry limit offers no Retry Closeout", async () => {
  const { question } = await askedAbout([], "budget_spent");
  expect(question.options).toEqual([]);
});

test("the exported re-verify path settles an unanswered question without the agent", async () => {
  const { db, asker, question } = await askedAbout([]);
  await db.run((q) =>
    q.exec(
      q.orm
        .update(q.t.question)
        .set({ status: "answered", answer: "Retry Closeout" })
        .where(eq(q.t.question.id, question.id)),
    ),
  );
  const answered = (await getQuestion(db, question.id))!;
  await db.transaction((q) =>
    verifyAgainSteps(q, answered, { now: NOW + 100, key: "policy-loaded" }),
  );
  expect((await getWorkItem(db, asker.itemId))?.state).toBe("verifying");
  expect((await jobs(db)).map((job) => job.jobKey)).toEqual([`policy-loaded:${question.id}`]);
  expect(await runs(db)).toBe(1);
});

test("a commit lookup GitHub could not answer offers only Retry Closeout and Stop", async () => {
  const { db } = await parked();
  await askCloseoutHelp(
    db,
    "ses_1",
    {
      ...help(
        "Closeout: blocked\nMessage: Closeout could not find the head commit d44e4ad3d57b… in acme/app.\nPaws looked in: local git (no mirror), GitHub (error: unreachable).\nGitHub could not be reached; retry Closeout.",
      ),
      cause: "host_unreachable",
    },
    { now: NOW },
  );
  const asked = (await listCloseoutRecoveries(db, "ENG-2"))[0]!;
  const question = await getQuestion(db, asked.questionId);
  expect(question?.options).toEqual(["Retry Closeout", "Stop"]);
  expect((await listOpenQuestions(db))[0]?.body).not.toContain("Reply with guidance");
});

test("a commit GitHub doesn't have keeps the guidance answer", async () => {
  const { db } = await parked();
  await askCloseoutHelp(
    db,
    "ses_1",
    help(
      "Closeout: blocked\nMessage: Closeout could not find the head commit d44e4ad3d57b… in acme/app.\nPaws looked in: local git (no mirror), GitHub (not found).\nThe agent's commit may not be pushed, or the branch was force-pushed.",
    ),
    { now: NOW },
  );
  expect((await listOpenQuestions(db))[0]?.body).toContain("Reply with guidance");
});

test("a question from before causes were saved takes guidance, whatever its summary says", async () => {
  const { db, asker } = await parked();
  const summary = `Agent preparation failed: the saved work branch was rewritten at ${"b".repeat(40)}.\nGone.`;
  await askCloseoutHelp(db, "ses_1", help(summary), { now: NOW });
  const [asked] = await listCloseoutRecoveries(db, asker.itemId);
  expect(asked).toMatchObject({ cause: null, causeCommit: null });
  expect((await getQuestion(db, asked!.questionId))?.options).toEqual(["Retry Closeout"]);
  await answer(db, reply("Continue from bbbbbbb"), questionEffects(db, { now: NOW + 100 }));
  expect(await getWorkItem(db, asker.itemId)).toMatchObject({ state: "queued" });
  expect((await getWorkItem(db, asker.itemId))?.checkpoint).not.toHaveProperty("restartFrom");
});
