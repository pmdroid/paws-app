import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { JOB_KIND } from "../core";
import {
  applyWorkItemEvent,
  beginImplementRun,
  beginMergeCall,
  endMergeCall,
  fixRecordSteps,
  fixRounds,
  getLinkAsk,
  getWorkItem,
  insertQueuedItem,
  listFixRecords,
  listJobs,
  listOutbox,
  recordLinearInstallation,
  syncWorkspaceMember,
  consumeSpendSplitSteps,
  spendSplitGrantedSteps,
  type Db,
} from "../db";
import type { StoredQuestion } from "../questions";
import { answerLinearLinkAsk } from "./linear-link-ask";
import { askWithLinkSteps, decideLinkAsk, guideLinkAsk } from "./link-ask";
import { seed } from "../../test/pglite-fixtures";
import { tempStore } from "../../test/pglite";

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
  const item = await insertQueuedItem(db, { id: "PAS-7", sessionKey: "ses_1", title: "Spend" });
  await beginImplementRun(db, item.id, NOW - 10);
  await applyWorkItemEvent(db, item.id, "turn_ended");
  await seed(
    db,
    (q) =>
      q.orm.update(q.t.workItem).set({ delegatedBy: "lead" }).where(eq(q.t.workItem.id, "PAS-7")),
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "ws", linearOrganizationId: "org", name: "K", createdAt: NOW }),
    (q) =>
      q.orm
        .insert(q.t.workspaceUser)
        .values({ id: "u", linearUserId: "lead", name: "Lea", email: "l@x.io" }),
  );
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

async function askSpend(db: Db, publicUrl: string | null, grantedUsd = 0, split?: number) {
  const item = (await getWorkItem(db, "PAS-7"))!;
  const spend = {
    spentUsd: 60 + grantedUsd,
    runs: 2,
    budgetUsd: 60,
    stepUsd: 60,
    grantedUsd,
    ...(split ? { split } : {}),
    held,
  };
  return db.transaction((q) =>
    askWithLinkSteps(q, {
      ...{ item, runId: item.currentRunId, kind: "spend", head: "", spend, publicUrl, now: NOW },
      detail: "",
    }),
  );
}

const actor = { workspaceId: "ws", userId: "u", name: "Lea" };
const decide = (db: Db, questionId: string, decision: "continue" | "split" | "stop") =>
  decideLinkAsk(db, {
    questionId,
    decision,
    note: null,
    answeredBy: "lead",
    actor,
    now: NOW + 100,
  });

async function linearReply(db: Db, body: string, waiting: StoredQuestion | null) {
  await recordLinearInstallation(db, {
    ...{ sessionId: "ses_1", organizationId: "org", oauthClientId: "client" },
    ...{ appUserId: "app", teamId: "team", observedAtMs: NOW },
  });
  await syncWorkspaceMember(db, {
    ...{
      workspaceId: "ws",
      userId: "u",
      role: "member",
      active: true,
      teamIds: ["team"],
      now: NOW,
    },
  });
  const event = {
    ...{ dedupeKey: body, deliveryId: null, source: "webhook" as const },
    ...{ action: "prompted" as const, sessionId: "ses_1", issueId: "PAS-7", activityId: null },
    ...{ actorId: "lead", body, signal: null, updatedAtMs: NOW + 100, payload: "{}" },
  };
  return answerLinearLinkAsk(db, event, waiting, NOW + 100, (input) =>
    decideLinkAsk(db, { ...input, now: NOW + 100 }),
  );
}

test("a spend ask stores its spend and the held turn and offers Keep going and Stop", async () => {
  const db = await setup();
  const { linkAsk } = await askSpend(db, null);
  const [record] = await listFixRecords(db);
  expect((await getWorkItem(db, "PAS-7"))?.state).toBe("awaiting_input");
  expect(record?.outcome).toBe("asked");
  expect(linkAsk).toMatchObject({ kind: "spend", headCommit: "", link: "" });
  expect(linkAsk.spend).toEqual({
    ...{ spentUsd: 60, runs: 2, budgetUsd: 60, stepUsd: 60, grantedUsd: 0 },
    held: { ...held, fixRecords: [record!.id] },
  });
  const outbox = await listOutbox(db);
  expect(outbox.some((row) => row.op === "linear.session.links")).toBe(false);
  expect(outbox.find((row) => row.op === "elicitation")?.payload).toMatchObject({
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

test("without a public link, Linear labels choose Keep going and Stop and free text grants nothing", async () => {
  const db = await setup();
  const first = await askSpend(db, null);
  expect(await linearReply(db, "keep going", first.question)).toBe(false);
  const guidance = { questionId: first.question.id, eventKey: "e1", body: "keep going" };
  expect(await guideLinkAsk(db, { ...guidance, answeredBy: "lead", now: NOW + 100 })).toBe(true);
  expect(await getLinkAsk(db, first.question.id)).toMatchObject({
    decision: null,
    spend: { grantedUsd: 0 },
  });
  const second = await askSpend(db, null);
  expect(await linearReply(db, "Keep going (+$60)", second.question)).toBe(true);
  expect((await getLinkAsk(db, second.question.id))?.spend?.grantedUsd).toBe(60);
  expect(await linearReply(db, "Keep going (+$60)", null)).toBe(true);
  expect((await getWorkItem(db, "PAS-7"))?.state).toBe("queued");
  const third = await askSpend(db, null, 60);
  expect(await linearReply(db, "Stop", third.question)).toBe(true);
  expect((await getWorkItem(db, "PAS-7"))?.state).toBe("failed");
  const failure = (await listOutbox(db)).find((row) =>
    row.idempotencyKey.includes(":spend_budget"),
  )!;
  expect((failure.payload as { body: string }).body).toContain(
    "Stopped at the agent spend budget, as Lea asked in Paws.",
  );
});

test("Split grants one split turn bound to its job until a runner command is assigned; typing split grants nothing", async () => {
  const db = await setup();
  const plain = await askSpend(db, null);
  expect(await decide(db, plain.question.id, "split")).toBe("rejected");
  const guide = (questionId: string, eventKey: string, body: string) =>
    guideLinkAsk(db, { questionId, eventKey, body, answeredBy: "lead", now: NOW + 100 });
  expect(await guide(plain.question.id, "e0", "keep at it")).toBe(true);
  const typed = await askSpend(db, null, 0, 2);
  const options = (await listOutbox(db)).filter((row) => row.op === "elicitation").at(-1)!.payload;
  expect(options).toMatchObject({ options: ["Keep going (+$60)", "Split the issue", "Stop"] });
  expect(await linearReply(db, "split", typed.question)).toBe(false);
  expect(await guide(typed.question.id, "e1", "split")).toBe(true);
  const granted = (id: string) => db.run((q) => spendSplitGrantedSteps(q, "PAS-7", id));
  const resumes = async () =>
    (await listJobs(db))
      .filter((job) => job.queue === JOB_KIND.resume)
      .map((job) => job.payload as Record<string, unknown>);
  expect(await getLinkAsk(db, typed.question.id)).toMatchObject({ decision: null });
  expect(await granted(typed.question.id)).toBe(false);
  expect((await resumes()).some((payload) => "spendSplit" in payload)).toBe(false);
  const { question } = await askSpend(db, null, 0, 2);
  expect(await linearReply(db, "Split the issue", question)).toBe(true);
  const job = (await resumes()).find((payload) => payload["spendSplit"] === question.id)!;
  expect(job["handoff"]).toContain("call propose_split with at most 2 sub-issues");
  expect(await granted(question.id)).toBe(true);
  const consume = (at: number) =>
    db.transaction((q) => consumeSpendSplitSteps(q, "PAS-7", question.id, at));
  expect(await consume(NOW + 200)).toBe(true);
  expect(await granted(question.id)).toBe(false);
  expect(await consume(NOW + 300)).toBe(false);
  expect((await getLinkAsk(db, question.id))?.spend?.splitStartedAt).toBe(NOW + 200);
});
