import { afterEach, expect, test } from "bun:test";
import { JOB_KIND } from "../core";
import {
  applyWorkItemEvent,
  beginImplementRun,
  fixRecordSteps,
  fixRounds,
  getLinkAsk,
  getWorkItem,
  listFixRecords,
  listJobs,
  type Db,
} from "../db";
import { pawsAnswererId } from "../questions";
import { askWithLinkSteps, decideLinkAsk } from "./link-ask";
import { tempStore } from "../../test/pglite";
import { insertSavedWork } from "../../test/saved-work-item";
import { postedTexts, TEST_STARTER, TEST_WORKSPACE } from "../../test/start-work";
import { beginMergeCall, endMergeCall } from "../../test/merge-calls";

const NOW = 1_700_000_000_000;
const held = {
  reason: "findings" as const,
  handoff: "Fix the Closeout findings: widgets.txt is missing the line.",
  payload: { fixRounds: 2, limit: 3, unfinishedCloseout: "test", ci: { head: "abc" } },
};

const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

async function setup() {
  const { db, close } = await tempStore();
  open.push(close);
  const item = await insertSavedWork(db, { id: "PAS-7", title: "Spend", now: NOW - 20 });
  await beginImplementRun(db, item.id, NOW - 10);
  await applyWorkItemEvent(db, item.id, "turn_ended");
  const current = (await getWorkItem(db, item.id))!;
  await db.transaction((q) =>
    fixRecordSteps(q, current, {
      reason: "findings",
      triggers: { findings: ["f1"] },
      headBefore: null,
      now: NOW - 5,
    }),
  );
  return db;
}

async function askSpend(db: Db, publicUrl: string | null, grantedUsd = 0, extra = {}) {
  const item = (await getWorkItem(db, "PAS-7"))!;
  const spend = {
    ...extra,
    spentUsd: 60 + grantedUsd,
    runs: 2,
    budgetUsd: 60,
    stepUsd: 60,
    grantedUsd,
    held,
  };
  return db.transaction((q) =>
    askWithLinkSteps(q, {
      ...{ item, runId: item.currentRunId, kind: "spend", head: "", spend, publicUrl, now: NOW },
      detail: "",
    }),
  );
}

const actor = { workspaceId: TEST_WORKSPACE, userId: TEST_STARTER, name: "Ada" };
const starter = pawsAnswererId(TEST_STARTER);
const answer = (questionId: string) => ({
  questionId,
  note: null,
  answeredBy: starter,
  actor,
  now: NOW + 100,
});
const decide = (db: Db, questionId: string, decision: "continue" | "split" | "stop") =>
  decideLinkAsk(db, { ...answer(questionId), decision });

test("a spend ask stores its spend and the held turn and offers Keep going and Stop", async () => {
  const db = await setup();
  const { linkAsk, question } = await askSpend(db, null);
  const [record] = await listFixRecords(db);
  expect((await getWorkItem(db, "PAS-7"))?.state).toBe("awaiting_input");
  expect(record?.outcome).toBe("asked");
  expect(linkAsk).toMatchObject({ kind: "spend", headCommit: "", link: "" });
  expect(linkAsk.spend).toEqual({
    ...{ spentUsd: 60, runs: 2, budgetUsd: 60, stepUsd: 60, grantedUsd: 0 },
    held: { ...held, fixRecords: [record!.id] },
  });
  expect(question).toMatchObject({
    options: ["Keep going (+$60)", "Stop"],
    body: [
      "**This item reached its agent spend budget.**\nAgent spend so far is $60 across 2 runs. Paws starts no new agent turn until you keep going (+$60) or stop.",
      "Choose an option above, or reply to send the agent guidance.",
    ].join("\n\n"),
  });
});

test("Keep going grants the step and resumes the held turn with its reason and payload", async () => {
  const db = await setup();
  const { question, linkAsk } = await askSpend(db, "https://paws.example/");
  expect(linkAsk.link).toBe("https://paws.example/dashboard/issues/PAS-7#spend-budget");
  expect(await fixRounds(db, "PAS-7")).toBe(0);
  expect(await decide(db, question.id, "continue")).toBe("answered");
  expect(await fixRounds(db, "PAS-7")).toBe(2);
  expect((await getLinkAsk(db, question.id))?.spend?.grantedUsd).toBe(60);
  expect((await getWorkItem(db, "PAS-7"))?.state).toBe("queued");
  const resume = (await listJobs(db)).find((job) => job.queue === JOB_KIND.resume)!;
  expect(resume.payload).toMatchObject({
    ...held.payload,
    reason: "findings",
    handoff: held.handoff,
  });
  expect((await listFixRecords(db))[0]).toMatchObject({ outcome: null, endedAt: null });
  const second = await askSpend(db, "https://paws.example/", 60);
  expect(await decide(db, second.question.id, "continue")).toBe("answered");
  expect((await getLinkAsk(db, second.question.id))?.spend?.grantedUsd).toBe(120);
});

test("a refused Keep going keeps the ask open and grants nothing", async () => {
  const db = await setup();
  const { question } = await askSpend(db, null);
  await beginMergeCall(db, "PAS-7", "abc", NOW);
  expect(await decide(db, question.id, "continue")).toBe("rejected");
  expect(await getLinkAsk(db, question.id)).toMatchObject({
    closedAt: null,
    spend: { grantedUsd: 0 },
  });
  await endMergeCall(db, "PAS-7");
  expect(await decide(db, question.id, "continue")).toBe("answered");
  expect((await getLinkAsk(db, question.id))?.spend?.grantedUsd).toBe(60);
});

test("Keep going at a turn limit raises only the turns", async () => {
  const db = await setup();
  const turns = { count: 15, limit: 15, step: 15, granted: 0 };
  const { question } = await askSpend(db, null, 60, { underBudget: true, turns });
  expect(question.options).toEqual(["Keep going (+15 turns)", "Stop"]);
  expect(await decide(db, question.id, "continue")).toBe("answered");
  expect((await getLinkAsk(db, question.id))?.spend).toMatchObject({
    grantedUsd: 60,
    turns: { granted: 15 },
  });
  expect((await getWorkItem(db, "PAS-7"))?.state).toBe("queued");
});

test("Stop at the budget ends the item, as asked, and grants nothing", async () => {
  const db = await setup();
  const { question } = await askSpend(db, null, 60);
  expect(await decide(db, question.id, "stop")).toBe("answered");
  expect((await getWorkItem(db, "PAS-7"))?.state).toBe("failed");
  expect((await getLinkAsk(db, question.id))?.spend?.grantedUsd).toBe(60);
  expect((await postedTexts(db, "error")).map(({ body }) => body)).toEqual([
    expect.stringContaining("Stopped at the agent spend budget, as Ada asked in Paws."),
  ]);
});

test("Split is refused unless it was offered, and restarts with the split handoff and grant", async () => {
  const db = await setup();
  const plain = await askSpend(db, null);
  expect(await decide(db, plain.question.id, "split")).toBe("rejected");
  expect((await getLinkAsk(db, plain.question.id))?.decision).toBeNull();
  const resumes = () =>
    listJobs(db).then((jobs) => jobs.filter((job) => job.queue === JOB_KIND.resume));
  expect(await decide(db, plain.question.id, "continue")).toBe("answered");
  expect((await resumes()).some((job) => "spendSplit" in (job.payload as object))).toBe(false);
  const offered = await askSpend(db, null, 0, { split: 3 });
  expect(offered.question.options).toEqual(["Keep going (+$60)", "Split the issue", "Stop"]);
  expect(await decide(db, offered.question.id, "split")).toBe("answered");
  expect((await getLinkAsk(db, offered.question.id))?.decision).toBe("split");
  const split = (await resumes()).find((job) => "spendSplit" in (job.payload as object));
  expect(split?.payload).toMatchObject({ spendSplit: offered.question.id, reason: "answer" });
  expect((split!.payload as { handoff: string }).handoff).toContain(
    "call propose_split with at most 3 sub-issues",
  );
});
