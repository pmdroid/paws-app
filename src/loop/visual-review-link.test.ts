import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { approvalsAtHead, type DecisionItem, type ResolvedEvidence } from "../closeout-spec";
import { JOB_KIND } from "../core";
import {
  applyWorkItemEvent,
  beginImplementRun,
  getLinkAsk,
  getWorkItem,
  getWorkItemSteps,
  listJobs,
  listVisualReviewMarks,
  listEvidence,
  saveEvidence,
  type Db,
} from "../db";
import { findOpenQuestion, getQuestion, getVisualReview, pawsAnswererId } from "../questions";
import { closeLinkAsksOnHead, decideLinkAsk } from "./link-ask";
import { closeOldVisualReviews } from "./old-visual-reviews";
import { awaitQuestionSteps } from "./operations";
import { approvalGivenSteps, openStageReview } from "./stage-review";
import {
  askForVisualReviewSteps,
  dueVisualReviewSteps,
  pendingVisualReviewSteps,
  visualReviewApprovalsSteps,
} from "./visual-review";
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
const REQUIREMENT: ResolvedEvidence = {
  id: "visual-proof",
  kind: "evidence",
  gate: "beforePR",
  media: ["image"],
  minimum: 1,
  approval: "human",
  paths: ["web/"],
};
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

async function reviewing(stage = false) {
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
  const current = (await getWorkItem(db, item.id))!;
  const asked = stage
    ? await openStageReview(db, {
        item: current,
        checks: [asking()],
        sessionId: item.sessionId,
        base: "base",
        head: HEAD,
        publicUrl: "https://paws.example/",
        now: NOW,
      })
    : await db.transaction((q) =>
        askForVisualReviewSteps(q, {
          item: current,
          runId: run.id,
          sessionId: item.sessionId,
          checkId: "visual-proof",
          evidenceIds: ["ev-1", "ev-2"],
          base: "base",
          head: HEAD,
          publicUrl: "https://paws.example/",
          now: NOW,
        }),
      );
  expect(asked).toBe(true);
  return {
    db,
    itemId: item.id,
    sessionId: item.sessionId,
    question: (await findOpenQuestion(db, item.sessionId))!,
  };
}

test("the visual review is a link ask with options, asked once", async () => {
  const { db, itemId, question } = await reviewing();
  expect((await getWorkItem(db, itemId))?.state).toBe("verifying");
  expect(question.kind).toBe("link");
  expect(await getLinkAsk(db, question.id)).toMatchObject({
    kind: "screenshots",
    headCommit: HEAD,
    link: "https://paws.example/dashboard/issues/ENG-103#visual-review",
    detail:
      "2 changed screens for visual-proof: Settings · Audit · 1440px, Settings · Audit · 390px.",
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
  expect(await db.run((q) => visualReviewApprovalsSteps(q, itemId, "ENG-103"))).toMatchObject([
    { checkId: "visual-proof", evidenceIds: ["ev-1", "ev-2"], approvedBy: starter, commit: HEAD },
  ]);
  expect(
    await db.run(function* (q) {
      const approvals = yield* visualReviewApprovalsSteps(q, itemId, "ENG-103");
      return yield* dueVisualReviewSteps(q, itemId, [REQUIREMENT], approvals);
    }),
  ).toBeNull();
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
  expect(await db.run((q) => visualReviewApprovalsSteps(q, itemId, "ENG-103"))).toEqual([]);
  expect((await getWorkItem(db, itemId))?.state).toBe("queued");
  const [resume] = (await listJobs(db)).filter((job) => job.queue === JOB_KIND.resume);
  expect((resume!.payload as { handoff: string }).handoff).toContain(
    "The reviewer requested changes in the visual review of check visual-proof:\napprove",
  );
});

test("a new head closes the open ask unless it has the same patch", async () => {
  const { db, itemId, sessionId, question } = await reviewing();
  expect(await closeLinkAsksOnHead(db, itemId, "rebased", NOW + 10, [question.id])).toBe(0);
  expect((await getLinkAsk(db, question.id))?.closedAt).toBeNull();
  expect(await closeLinkAsksOnHead(db, itemId, "different", NOW + 20)).toBe(1);
  expect((await getLinkAsk(db, question.id))?.closedReason).toBe("head_moved");
  expect(await findOpenQuestion(db, sessionId)).toBeNull();
});

let repo: string | null = null;
afterEach(() => {
  if (repo) rmSync(repo, { recursive: true, force: true });
  repo = null;
});

test("a later commit with a different patch asks again", async () => {
  repo = mkdtempSync(path.join(tmpdir(), "paws-visual-review-"));
  const dir = repo;
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(
      ["git", "-c", "user.name=Paws Test", "-c", "user.email=paws-test@example.invalid", ...args],
      { cwd: dir, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } },
    );
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  const commit = (text: string) => {
    mkdirSync(path.join(dir, "web"), { recursive: true });
    writeFileSync(path.join(dir, "web/page.tsx"), `${text}\n`);
    git("add", "-A");
    git("commit", "-q", "--no-gpg-sign", "-m", text);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main");
  const base = commit("base");
  const approved = commit("retry button on one line");
  const { db, itemId, question } = await reviewing();
  await seed(db, (q) =>
    q.orm
      .update(q.t.linkAsk)
      .set({ headCommit: approved })
      .where(eq(q.t.linkAsk.questionId, question.id)),
  );
  await decideLinkAsk(db, {
    questionId: question.id,
    decision: "approve",
    note: null,
    answeredBy: starter,
    actor,
    now: NOW + 100,
  });
  const approvals = await db.run((q) => visualReviewApprovalsSteps(q, itemId, "ENG-103"));
  expect(await approvalsAtHead(dir, approved, approvals, [REQUIREMENT], undefined, base)).toEqual(
    approvals,
  );
  const changed = commit("retry button wraps again");
  const kept = await approvalsAtHead(dir, changed, approvals, [REQUIREMENT], undefined, base);
  expect(kept).toEqual([]);
  expect(
    (await db.run((q) => dueVisualReviewSteps(q, itemId, [REQUIREMENT], kept)))?.evidenceIds,
  ).toEqual(["ev-1", "ev-2"]);
});

test("an approved request counts for its own check, commit and list only", async () => {
  const { db, itemId, question } = await reviewing(true);
  const approved = (head = HEAD, digest = DIGEST, check = "visual-proof") =>
    db.run((q) => approvalGivenSteps(q, itemId, check, head, digest));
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
  const { db, itemId, question } = await reviewing(true);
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
    await db.run((q) => approvalGivenSteps(q, itemId, "visual-proof", "new-head", DIGEST)),
  ).toBe(false);
  const pending = (await findOpenQuestion(db, item.sessionId))!;
  expect(await getVisualReview(db, pending.id)).toMatchObject({
    evidenceIds: ["ev-1", "ev-2"],
    headCommit: "new-head",
    carried: [],
  });
});

test("a request from an older Paws closes at the start and its check runs again", async () => {
  const { db, itemId, question } = await reviewing();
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
  const today = await reviewing(true);
  await closeOldVisualReviews(today.db, NOW + 100);
  expect((await getQuestion(today.db, today.question.id))?.status).toBe("open");

  const paused = await reviewing();
  await applyWorkItemEvent(paused.db, paused.itemId, "pause");
  expect((await getWorkItem(paused.db, paused.itemId))?.state).toBe("paused");
  await closeOldVisualReviews(paused.db, NOW + 100);
  expect((await getQuestion(paused.db, paused.question.id))?.status).toBe("cancelled");
  expect((await getWorkItem(paused.db, paused.itemId))?.state).toBe("paused");
  expect((await listJobs(paused.db)).filter((job) => job.queue === JOB_KIND.reverify)).toEqual([]);
});

test("a JSON report never counts as the picture a person has to look at", async () => {
  const { db, itemId } = await reviewing();
  const row = (await listEvidence(db, itemId))[0]!;
  const requirement = { ...REQUIREMENT, id: "report-only" };
  const due = () => db.run((q) => dueVisualReviewSteps(q, itemId, [requirement], []));
  const file = { ...row, checkId: requirement.id, sha256: "c".repeat(64) };
  await saveEvidence(db, { ...file, id: "report", mediaType: "application/json" });
  expect(await due()).toBeNull();
  await saveEvidence(db, { ...file, id: "picture", displayName: "Settings.png" });
  expect((await due())?.evidenceIds).toEqual(["picture"]);
});
