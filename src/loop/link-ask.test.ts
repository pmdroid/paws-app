import { afterEach, expect, test } from "bun:test";
import { JOB_KIND } from "../core";
import {
  applyWorkItemEvent,
  beginImplementRun,
  getLinkAsk,
  getWorkItem,
  listJobs,
  listOutbox,
  type Db,
} from "../db";
import { findOpenQuestion, getQuestion, pawsAnswererId } from "../questions";
import {
  askWithLinkSteps,
  closeLinkAsksOnHead,
  decideLinkAsk,
  LINK_ASK_NEEDS_PUBLIC_URL,
} from "./link-ask";
import { tempStore } from "../../test/pglite";
import { addTestMember, insertSavedWork } from "../../test/saved-work-item";
import { postedTexts, TEST_STARTER, TEST_WORKSPACE } from "../../test/start-work";

const NOW = 1_700_000_000_000;
const HEAD = "7f65200aa1b2c3d4e5f6";

const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

function audit(db: Db) {
  return db.run((q) =>
    q.all(
      q.orm
        .select({
          userId: q.t.workspaceAccessAudit.userId,
          action: q.t.workspaceAccessAudit.action,
          subject: q.t.workspaceAccessAudit.subject,
        })
        .from(q.t.workspaceAccessAudit),
    ),
  );
}

async function asked(
  publicUrl: string | null = "https://paws.example/",
  kind: "bypass" | "risk" | "question" = "bypass",
) {
  const { db, close } = await tempStore();
  open.push(close);
  const item = await insertSavedWork(db, { id: "PAS-633", title: "Signed URLs", now: NOW - 20 });
  await addTestMember(db, "colleague", NOW);
  const { run } = await beginImplementRun(db, item.id, NOW - 10);
  await applyWorkItemEvent(db, item.id, "turn_ended");
  const current = (await getWorkItem(db, item.id))!;
  const opened = await db.transaction((q) =>
    askWithLinkSteps(q, {
      item: current,
      runId: run.id,
      kind,
      head: HEAD,
      detail: "independent-review failed (P1, docs/smoke-test.md). 7 other checks passed.",
      publicUrl,
      now: NOW,
    }),
  );
  return { db, itemId: item.id, ...opened };
}

const actor = { workspaceId: TEST_WORKSPACE, userId: TEST_STARTER, name: "Ada" };
const starter = pawsAnswererId(TEST_STARTER);

test("a link ask opens one question with options on the session of the work", async () => {
  const { db, itemId, question, linkAsk } = await asked();
  const item = (await getWorkItem(db, itemId))!;
  expect(item.state).toBe("awaiting_input");
  expect(linkAsk).toMatchObject({
    kind: "bypass",
    headCommit: HEAD,
    link: "https://paws.example/dashboard/issues/PAS-633#closeout",
  });
  expect(await findOpenQuestion(db, item.sessionId)).toMatchObject({
    id: question.id,
    kind: "link",
    sessionId: item.sessionId,
    options: ["Send back to the agent", "Stop"],
    body: [
      "**Closeout needs your decision on 7f65200.**\nindependent-review failed (P1, docs/smoke-test.md). 7 other checks passed.",
      "Decide in Paws: https://paws.example/dashboard/issues/PAS-633#closeout",
      "Choose an option above, or reply to send the agent guidance.",
    ].join("\n\n"),
  });
  expect((await listOutbox(db)).filter((row) => row.status === "pending")).toEqual([]);
});

test("a Paws without a public HTTPS link refuses to ask with a link", async () => {
  await expect(asked(null)).rejects.toThrow(LINK_ASK_NEEDS_PUBLIC_URL);
  await expect(asked("http://127.0.0.1:8787")).rejects.toThrow(LINK_ASK_NEEDS_PUBLIC_URL);
});

test("an answer from a member who neither started the work nor is an admin is refused", async () => {
  const { db, itemId, question } = await asked();
  expect(
    await decideLinkAsk(db, {
      questionId: question.id,
      decision: "approve",
      note: null,
      answeredBy: pawsAnswererId("colleague"),
      actor: { workspaceId: TEST_WORKSPACE, userId: "colleague", name: "colleague" },
      now: NOW + 100,
    }),
  ).toBe("forbidden");
  expect((await getQuestion(db, question.id))?.status).toBe("open");
  expect((await getLinkAsk(db, question.id))?.closedAt).toBeNull();
  expect((await getWorkItem(db, itemId))?.state).toBe("awaiting_input");
});

test("the starter decides on the item page: audit row, decided note, back to the merge queue", async () => {
  const { db, itemId, question } = await asked("https://paws.example/", "risk");
  expect(
    await decideLinkAsk(db, {
      questionId: question.id,
      decision: "approve",
      note: "Flaky reviewer finding, docs only.",
      answeredBy: starter,
      actor,
      now: NOW + 100,
    }),
  ).toBe("answered");
  expect(await getLinkAsk(db, question.id)).toMatchObject({
    decision: "approve",
    decidedBy: starter,
    closedReason: "decided",
  });
  expect(await audit(db)).toEqual([
    {
      userId: TEST_STARTER,
      action: "decision.risk.approve",
      subject: "PAS-633 · 7f65200 · Flaky reviewer finding, docs only.",
    },
  ]);
  expect(await postedTexts(db, "response")).toEqual([
    {
      itemId,
      kind: "response",
      body: "Ada approved the high-risk changes in 7f65200 in Paws. The pull request joins the merge queue.\n\nFlaky reviewer finding, docs only.",
    },
  ]);
  expect((await getWorkItem(db, itemId))?.state).toBe("verifying");
  expect(
    await decideLinkAsk(db, {
      questionId: question.id,
      decision: "changes",
      note: "Never mind",
      answeredBy: starter,
      actor,
      now: NOW + 200,
    }),
  ).toBe("rejected");
});

test("a new head closes the open ask", async () => {
  const { db, question } = await asked();
  expect(await closeLinkAsksOnHead(db, "PAS-633", HEAD, NOW + 50)).toBe(0);
  expect(await closeLinkAsksOnHead(db, "PAS-633", "4b317d5ffff", NOW + 100)).toBe(1);
  expect(await getLinkAsk(db, question.id)).toMatchObject({
    closedReason: "head_moved",
    decision: null,
  });
  expect((await getQuestion(db, question.id))?.status).toBe("cancelled");
  expect(await findOpenQuestion(db, question.sessionId)).toBeNull();
  expect(
    await decideLinkAsk(db, {
      questionId: question.id,
      decision: "approve",
      note: null,
      answeredBy: starter,
      actor,
      now: NOW + 200,
    }),
  ).toBe("rejected");
});

test("the starter's written answer to a link question reaches the agent", async () => {
  const { db, itemId, question } = await asked(undefined, "question");
  const answer = (userId: string) =>
    decideLinkAsk(db, {
      questionId: question.id,
      decision: "answer",
      note: "Use tabs.",
      answeredBy: pawsAnswererId(userId),
      actor: { workspaceId: TEST_WORKSPACE, userId, name: userId },
      now: NOW + 100,
    });
  expect(await answer("colleague")).toBe("forbidden");
  expect(await getLinkAsk(db, question.id)).toMatchObject({ closedAt: null });
  expect(await answer(TEST_STARTER)).toBe("answered");
  expect(await getLinkAsk(db, question.id)).toMatchObject({
    decision: "answer",
    note: "Use tabs.",
    decidedBy: starter,
  });
  expect((await getQuestion(db, question.id))?.status).toBe("answered");
  expect((await getWorkItem(db, itemId))?.state).toBe("queued");
  const resume = (await listJobs(db)).find((job) => job.queue === JOB_KIND.resume)!;
  expect((resume.payload as { handoff: string }).handoff).toContain("Use tabs.");
});

test("Split leads the options when it is recommended, and the starter can choose it", async () => {
  const { db, itemId } = await asked(undefined, "question");
  expect(await closeLinkAsksOnHead(db, itemId, "1234567abcdef", NOW + 1)).toBe(1);
  const item = (await getWorkItem(db, itemId))!;
  const { question } = await db.transaction((q) =>
    askWithLinkSteps(q, {
      item,
      runId: item.currentRunId,
      kind: "rounds",
      head: "1234567abcdef",
      detail: "",
      rounds: {
        ...{ rounds: [{ head: "1234567abcdef", findings: 2, lines: 840 }], open: [] },
        ...{ bugClass: null, limit: 4, handoff: "", split: 3 },
        recommendSplit: "The last round's diff is 840 lines.",
      },
      publicUrl: "https://paws.example/",
      now: NOW + 2,
    }),
  );
  expect(question.options[0]).toBe("Split the issue");
  expect(
    await decideLinkAsk(db, {
      questionId: question.id,
      decision: "split",
      note: null,
      answeredBy: starter,
      actor,
      now: NOW + 100,
    }),
  ).toBe("answered");
  expect(await getLinkAsk(db, question.id)).toMatchObject({
    decision: "split",
    decidedBy: starter,
  });
});
