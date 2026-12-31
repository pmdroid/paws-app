import { afterEach, expect, test } from "bun:test";
import type { DecisionItem } from "../closeout-spec";
import { JOB_KIND } from "../core";
import {
  applyWorkItemEvent,
  beginImplementRun,
  getLinkAsk,
  getWorkItem,
  getWorkItemSteps,
  listJobs,
  listVisualReviewMarks,
  saveEvidence,
  type Db,
} from "../db";
import { findOpenQuestion, getQuestion, getVisualReview, pawsAnswererId } from "../questions";
import { closeLinkAsksOnHead, decideLinkAsk } from "./link-ask";
import { closeOldVisualReviews } from "./old-visual-reviews";
import { awaitQuestionSteps } from "./operations";
import { approvalGivenSteps, openStageReview } from "./stage-review";
import { pendingVisualReviewSteps } from "./visual-review";
import { eq } from "drizzle-orm";
import { seed } from "../../test/pglite-fixtures";
import { tempStore } from "../../test/pglite";
import { addTestMember, insertSavedWork } from "../../test/saved-work-item";
import { askedQuestions, postedTexts, TEST_STARTER, TEST_WORKSPACE } from "../../test/start-work";

const open: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

const NOW = 1_700_000_000_000;
const HEAD = "4b317d5aa1b2c3d4e5f6";
const actor = { workspaceId: TEST_WORKSPACE, userId: TEST_STARTER, name: "Ada" };
const starter = pawsAnswererId(TEST_STARTER);

const refs = () => ["ev-1", "ev-2"].map((id) => ({ id, sha256: id.padEnd(64, "0") }));

const DIGEST = "a".repeat(64);

/* Why: What a check that asks a person leaves in the Closeout result. */
const asking = (evidence = refs(), digest = DIGEST): DecisionItem => ({
  id: "visual-proof",
  kind: "verify",
  state: "missing",
  message: "These pages look different. Is that right?",
  stage: {
    displayName: "Screenshots",
    stageId: "screenshots",
    visualReview: true,
    findings: [],
    evidence,
    approval: {
      question: "These pages look different. Is that right?",
      show: evidence.map((file) => ({ kind: "image", title: file.id, file })),
      draw: true,
      digest,
    },
  },
});

async function seedEvidence(db: Db, itemId: string, runId: string) {
  for (const [id, name] of [
    ["ev-1", "Settings · Audit · 1440px"],
    ["ev-2", "Settings · Audit · 390px"],
  ] as const)
    await saveEvidence(db, {
      id,
      itemId,
      runId,
      checkId: "visual-proof",
      attempt: 1,
      mediaType: "image/png",
      sizeBytes: 10,
      sha256: id.padEnd(64, "0"),
      displayName: name,
      headCommit: HEAD,
      createdAt: NOW - 5,
    });
}

async function reviewing() {
  const { db, close } = await tempStore();
  open.push(close);
  const item = await insertSavedWork(db, {
    id: "ENG-103",
    title: "Signed URLs",
    now: NOW - 20,
  });
  const { run } = await beginImplementRun(db, item.id, NOW - 10);
  await applyWorkItemEvent(db, item.id, "turn_ended");
  await seedEvidence(db, item.id, run.id);
  const asked = await openStageReview(db, {
    item: (await getWorkItem(db, item.id))!,
    checks: [asking()],
    sessionId: item.sessionId,
    base: "base",
    head: HEAD,
    publicUrl: "https://paws.example/",
    now: NOW,
  });
  expect(asked).toBe(true);
  return {
    db,
    itemId: item.id,
    sessionId: item.sessionId,
    question: (await findOpenQuestion(db, item.sessionId))!,
  };
}

/* Why: An older Paws saved a review without what a check asked. */
async function reviewingOld() {
  const review = await reviewing();
  await seed(review.db, (q) =>
    q.orm
      .update(q.t.visualReview)
      .set({ approval: null })
      .where(eq(q.t.visualReview.questionId, review.question.id)),
  );
  return review;
}

test("the visual review is a link ask with options, asked once", async () => {
  const { db, itemId, question } = await reviewing();
  expect((await getWorkItem(db, itemId))?.state).toBe("verifying");
  expect(question.kind).toBe("link");
  expect(await getLinkAsk(db, question.id)).toMatchObject({
    kind: "screenshots",
    headCommit: HEAD,
    link: "https://paws.example/dashboard/issues/ENG-103#visual-review",
    detail: "visual-proof asks about 4b317d5 and shows: ev-1, ev-2.",
  });
  expect(await getVisualReview(db, question.id)).toMatchObject({
    evidenceIds: ["ev-1", "ev-2"],
    headCommit: HEAD,
    outcome: null,
  });
  const current = (await getWorkItem(db, itemId))!;
  expect((await db.run((q) => pendingVisualReviewSteps(q, current)))?.question.id).toBe(
    question.id,
  );
  expect(await askedQuestions(db)).toHaveLength(1);
  expect(question.options).toEqual([`Approve ${HEAD.slice(0, 7)}`, "Request changes", "Stop"]);
  expect(await listJobs(db)).toEqual([]);
});

test("Approve on the page passes the check for that head and those files", async () => {
  const { db, itemId, question } = await reviewing();
  const outcome = await decideLinkAsk(db, {
    questionId: question.id,
    decision: "approve",
    note: null,
    answeredBy: starter,
    actor,
    now: NOW + 100,
  });
  expect(outcome).toBe("answered");
  expect(await getVisualReview(db, question.id)).toMatchObject({
    outcome: "accepted",
    answeredBy: starter,
    headCommit: HEAD,
  });
  expect((await getWorkItem(db, itemId))?.state).toBe("verifying");
  expect((await listJobs(db)).filter((job) => job.queue === JOB_KIND.resume)).toEqual([]);
  expect((await postedTexts(db)).map(({ body }) => body)).toContain(
    "Ada approved 4b317d5 in Paws.",
  );
});

test("Approve after the other checks finished completes the evaluation of the same head", async () => {
  const { db, itemId, question } = await reviewing();
  const current = (await getWorkItem(db, itemId))!;
  await db.transaction((q) => awaitQuestionSteps(q, current, question, NOW + 50));
  expect((await getWorkItem(db, itemId))?.state).toBe("awaiting_input");
  await decideLinkAsk(db, {
    questionId: question.id,
    decision: "approve",
    note: null,
    answeredBy: starter,
    actor,
    now: NOW + 100,
  });
  expect((await getWorkItem(db, itemId))?.state).toBe("verifying");
  expect(
    (await listJobs(db))
      .filter((job) => job.queue === JOB_KIND.reverify)
      .map((job) => [job.jobKey, job.payload]),
  ).toEqual([[`visual-review-accepted:${question.id}`, { itemId, decide: true }]]);
});

test("a member who neither started the work nor is an admin cannot approve on the page", async () => {
  const { db, question } = await reviewing();
  await addTestMember(db, "colleague", NOW);
  expect(
    await decideLinkAsk(db, {
      questionId: question.id,
      decision: "approve",
      note: null,
      answeredBy: pawsAnswererId("colleague"),
      actor: { ...actor, userId: "colleague", name: "colleague" },
      now: NOW + 100,
    }),
  ).toBe("forbidden");
  expect((await getVisualReview(db, question.id))?.outcome).toBeNull();
});

test("Request changes on the page restarts the item with the marks and the note", async () => {
  const { db, itemId, question } = await reviewing();
  const marks = [
    {
      id: "mark-1",
      questionId: question.id,
      evidenceId: "ev-2",
      sizeBytes: 12,
      sha256: "a".repeat(64),
      createdAt: NOW + 90,
    },
  ];
  const outcome = await decideLinkAsk(db, {
    questionId: question.id,
    decision: "changes",
    note: "The Retry button wraps under the row.",
    answeredBy: starter,
    actor,
    marks,
    now: NOW + 100,
  });
  expect(outcome).toBe("answered");
  expect(await getVisualReview(db, question.id)).toMatchObject({
    outcome: "changes_requested",
    feedback: "The Retry button wraps under the row.",
  });
  expect((await listVisualReviewMarks(db, question.id)).map((mark) => mark.id)).toEqual(["mark-1"]);
  expect((await getWorkItem(db, itemId))?.state).toBe("queued");
  const [resume] = (await listJobs(db)).filter((job) => job.queue === JOB_KIND.resume);
  const handoff = (resume!.payload as { handoff: string }).handoff;
  expect(handoff).toContain("The Retry button wraps under the row.");
  expect(handoff).toContain("Settings · Audit · 390px (evidence ev-2");
  expect((resume!.payload as { reason: string }).reason).toBe("review");
});

test("a decision rechecks the review head, item and evidence binding before storing marks", async () => {
  const { db, itemId, question } = await reviewing();
  const mark = {
    id: "mark-stale",
    questionId: question.id,
    evidenceId: "ev-2",
    sizeBytes: 12,
    sha256: "b".repeat(64),
    createdAt: NOW + 90,
  };
  const bindings = [
    {
      itemId,
      workspaceId: TEST_WORKSPACE,
      headCommit: "b".repeat(40),
      evidenceIds: ["ev-1", "ev-2"],
    },
    { itemId, workspaceId: TEST_WORKSPACE, headCommit: HEAD, evidenceIds: ["ev-1"] },
    {
      itemId: "other",
      workspaceId: TEST_WORKSPACE,
      headCommit: HEAD,
      evidenceIds: ["ev-1", "ev-2"],
    },
  ];
  for (const binding of bindings) {
    expect(
      await decideLinkAsk(db, {
        questionId: question.id,
        decision: "changes",
        note: "The Retry button wraps under the row.",
        answeredBy: starter,
        actor,
        marks: [mark],
        binding,
        now: NOW + 100,
      }),
    ).toBe("rejected");
  }
  expect((await getQuestion(db, question.id))?.status).toBe("open");
  expect(await listVisualReviewMarks(db, question.id)).toEqual([]);
  expect((await getVisualReview(db, question.id))?.outcome).toBeNull();
  expect((await getWorkItem(db, itemId))?.state).toBe("verifying");
  expect((await listJobs(db)).filter((job) => job.queue === JOB_KIND.resume)).toEqual([]);
});

test("Request changes with a note that says approve never approves", async () => {
  const { db, itemId, question } = await reviewing();
  expect(
    await decideLinkAsk(db, {
      questionId: question.id,
      decision: "changes",
      note: "approve",
      answeredBy: starter,
      actor,
      now: NOW + 100,
    }),
  ).toBe("answered");
  expect(await getVisualReview(db, question.id)).toMatchObject({
    outcome: "changes_requested",
    feedback: "approve",
  });
  expect(
    await db.run((q) => approvalGivenSteps(q, itemId, "visual-proof", HEAD, { digest: DIGEST })),
  ).toBe(false);
  expect((await getWorkItem(db, itemId))?.state).toBe("queued");
  const [resume] = (await listJobs(db)).filter((job) => job.queue === JOB_KIND.resume);
  expect((resume!.payload as { handoff: string }).handoff).toContain(
    "The person asked for changes:\napprove\n",
  );
});

test("a new head closes the open ask", async () => {
  const { db, itemId, sessionId, question } = await reviewing();
  expect(await closeLinkAsksOnHead(db, itemId, HEAD, NOW + 10)).toBe(0);
  expect((await getLinkAsk(db, question.id))?.closedAt).toBeNull();
  expect(await closeLinkAsksOnHead(db, itemId, "different", NOW + 20)).toBe(1);
  expect((await getLinkAsk(db, question.id))?.closedReason).toBe("head_moved");
  expect(await findOpenQuestion(db, sessionId)).toBeNull();
});

test("an approved request counts for its own check, commit and list only", async () => {
  const { db, itemId, question } = await reviewing();
  const approved = (head = HEAD, digest = DIGEST, check = "visual-proof") =>
    db.run((q) => approvalGivenSteps(q, itemId, check, head, { digest }));
  expect(await approved()).toBe(false);
  expect(await getVisualReview(db, question.id)).toMatchObject({
    evidenceIds: ["ev-1", "ev-2"],
    headCommit: HEAD,
  });
  const current = (await getWorkItem(db, itemId))!;
  await db.transaction((q) => awaitQuestionSteps(q, current, question, NOW + 50));
  expect((await getWorkItem(db, itemId))?.state).toBe("awaiting_input");
  expect(
    await decideLinkAsk(db, {
      questionId: question.id,
      decision: "approve",
      note: null,
      answeredBy: pawsAnswererId("colleague"),
      actor: { ...actor, userId: "colleague", name: "Col" },
      now: NOW + 60,
    }),
  ).toBe("forbidden");
  expect(await approved()).toBe(false);
  expect(
    await decideLinkAsk(db, {
      questionId: question.id,
      decision: "approve",
      note: null,
      answeredBy: starter,
      actor,
      now: NOW + 100,
    }),
  ).toBe("answered");
  expect((await listJobs(db)).filter((job) => job.queue === JOB_KIND.resume)).toEqual([]);
  expect(
    (await listJobs(db))
      .filter((job) => job.queue === JOB_KIND.reverify)
      .map((job) => [job.jobKey, job.payload]),
  ).toEqual([[`visual-review-accepted:${question.id}`, { itemId, decide: true }]]);
  expect(await approved()).toBe(true);
  expect(await approved("different")).toBe(false);
  expect(await approved(HEAD, "b".repeat(64))).toBe(false);
  expect(await approved(HEAD, DIGEST, "another-check")).toBe(false);
});

test("a new commit is asked about again, even with the same pictures", async () => {
  const { db, itemId, question } = await reviewing();
  expect(
    await decideLinkAsk(db, {
      questionId: question.id,
      decision: "approve",
      note: null,
      answeredBy: starter,
      actor,
      now: NOW + 100,
    }),
  ).toBe("answered");
  const item = (await getWorkItem(db, itemId))!;
  const ask = (head: string) =>
    openStageReview(db, {
      item,
      checks: [asking()],
      sessionId: item.sessionId,
      publicUrl: "https://paws.example/",
      base: "base",
      head,
      now: NOW + 300,
    });
  expect(await ask(HEAD)).toBe(false);
  expect(await findOpenQuestion(db, item.sessionId)).toBeNull();
  expect(await ask("new-head")).toBe(true);
  expect(
    await db.run((q) =>
      approvalGivenSteps(q, itemId, "visual-proof", "new-head", { digest: DIGEST }),
    ),
  ).toBe(false);
  const pending = (await findOpenQuestion(db, item.sessionId))!;
  expect(await getVisualReview(db, pending.id)).toMatchObject({
    evidenceIds: ["ev-1", "ev-2"],
    headCommit: "new-head",
  });
});

test("a request from an older Paws closes at the start and its check runs again", async () => {
  const { db, itemId, question } = await reviewingOld();
  await db.transaction(function* (q) {
    yield* awaitQuestionSteps(q, (yield* getWorkItemSteps(q, itemId))!, question, NOW + 50);
  });
  const rechecks = async () =>
    (await listJobs(db))
      .filter((job) => job.queue === JOB_KIND.reverify)
      .map((job) => [job.jobKey, job.payload]);
  await closeOldVisualReviews(db, NOW + 100);
  expect((await getQuestion(db, question.id))?.status).toBe("cancelled");
  expect((await getWorkItem(db, itemId))?.state).toBe("verifying");
  expect(await rechecks()).toEqual([
    [`visual-review-updated:${question.id}`, { itemId, decide: true }],
  ]);
  const notes = async () =>
    (await postedTexts(db)).filter(({ body }) => body.includes("Paws was updated"));
  expect(await notes()).toMatchObject([
    { itemId, body: "Paws was updated, so this check runs again." },
  ]);
  expect(
    await decideLinkAsk(db, {
      questionId: question.id,
      decision: "approve",
      note: null,
      answeredBy: starter,
      actor,
      now: NOW + 200,
    }),
  ).not.toBe("answered");

  await closeOldVisualReviews(db, NOW + 300);
  expect(await rechecks()).toHaveLength(1);
  expect(await notes()).toHaveLength(1);
});

test("the start leaves a request in today's form alone, and paused work paused", async () => {
  const today = await reviewing();
  await closeOldVisualReviews(today.db, NOW + 100);
  expect((await getQuestion(today.db, today.question.id))?.status).toBe("open");

  const paused = await reviewingOld();
  await applyWorkItemEvent(paused.db, paused.itemId, "pause");
  expect((await getWorkItem(paused.db, paused.itemId))?.state).toBe("paused");
  await closeOldVisualReviews(paused.db, NOW + 100);
  expect((await getQuestion(paused.db, paused.question.id))?.status).toBe("cancelled");
  expect((await getWorkItem(paused.db, paused.itemId))?.state).toBe("paused");
  expect((await listJobs(paused.db)).filter((job) => job.queue === JOB_KIND.reverify)).toEqual([]);
});
