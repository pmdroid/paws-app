import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { approvalsAtHead, type ResolvedEvidence } from "../closeout-spec";
import { JOB_KIND } from "../core";
import {
  applyWorkItemEvent,
  beginImplementRun,
  getLinkAsk,
  getWorkItem,
  insertQueuedItem,
  listJobs,
  listOutbox,
  listVisualReviewMarks,
  saveEvidence,
  type Db,
} from "../db";
import { findOpenQuestion, getQuestion, getVisualReview, LINK_ASK_REMINDER_MS } from "../questions";
import { saveSchedulingContextSteps } from "../scheduler";
import { closeLinkAsksOnHead, decideLinkAsk, guideLinkAsk } from "./link-ask";
import { awaitQuestionSteps } from "./operations";
import { openStageReview, stageReviewApprovedSteps } from "./stage-review";
import {
  askForVisualReviewSteps,
  dueVisualReviewSteps,
  pendingVisualReviewSteps,
  VISUAL_REVIEW_REPLY_NOTE,
  visualReviewApprovalsSteps,
} from "./visual-review";
import { eq } from "drizzle-orm";
import { seed } from "../../test/pglite-fixtures";
import { tempStore } from "../../test/pglite";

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
const actor = { workspaceId: "ws", userId: "user-lead", name: "Lea" };

const refs = () => ["ev-1", "ev-2"].map((id) => ({ id, sha256: id.padEnd(64, "0") }));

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
  const item = await insertQueuedItem(db, {
    id: "ENG-103",
    sessionKey: "ses_1",
    title: "Signed URLs",
  });
  const { run } = await beginImplementRun(db, item.id, NOW - 10);
  await applyWorkItemEvent(db, item.id, "turn_ended");
  await seed(
    db,
    (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ delegatedBy: "delegator" })
        .where(eq(q.t.workItem.id, item.id)),
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "ws", linearOrganizationId: "org", name: "Kyku", createdAt: NOW }),
    (q) =>
      q.orm
        .insert(q.t.workspaceUser)
        .values({ id: "user-lead", linearUserId: "lead", name: "Lea", email: "lea@example.com" }),
  );
  await db.run((q) =>
    saveSchedulingContextSteps(q, { itemId: item.id, projectId: "project", projectLeadId: "lead" }),
  );
  await seedEvidence(db, item.id, run.id);
  const current = (await getWorkItem(db, item.id))!;
  const asked = stage
    ? await openStageReview(db, {
        item: current,
        checks: [
          {
            id: "visual-proof",
            kind: "verify",
            state: "missing",
            message: "Screens differ",
            stage: {
              displayName: "Screenshots",
              stageId: "screenshots",
              visualReview: true,
              findings: [],
              evidence: refs(),
            },
          },
        ],
        sessionId: "ses_1",
        base: "base",
        head: HEAD,
        publicUrl: "https://paws.example/",
        now: NOW,
      })
    : await db.transaction((q) =>
        askForVisualReviewSteps(q, {
          item: current,
          runId: run.id,
          sessionId: "ses_1",
          checkId: "visual-proof",
          evidenceIds: ["ev-1", "ev-2"],
          base: "base",
          head: HEAD,
          publicUrl: "https://paws.example/",
          now: NOW,
        }),
      );
  expect(asked).toBe(true);
  return { db, itemId: item.id, question: (await findOpenQuestion(db, "ses_1"))! };
}

test("the visual review is a link ask with options, reminded once from the shared link ask", async () => {
  const { db, itemId, question } = await reviewing();
  expect((await getWorkItem(db, itemId))?.state).toBe("verifying");
  expect(question.kind).toBe("link");
  expect(await getLinkAsk(db, question.id)).toMatchObject({
    kind: "screenshots",
    headCommit: HEAD,
    link: "https://paws.example/dashboard/issues/ENG-103#visual-review",
    answerers: ["delegator", "lead"],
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
  const elicitations = (await listOutbox(db)).filter((row) => row.op === "elicitation");
  expect(elicitations).toHaveLength(1);
  const payload = elicitations[0]!.payload as { options: unknown[]; body: string };
  expect(payload.options).toEqual([
    `Accept the screens of ${HEAD.slice(0, 7)}`,
    "Request changes",
    "Stop",
  ]);
  expect(payload.body).toContain(
    "Decide in Paws: https://paws.example/dashboard/issues/ENG-103#visual-review",
  );
  expect(payload.body).toContain("Choose an option above, or reply to send the agent guidance.");
  expect((await listJobs(db)).map((job) => [job.queue, job.runAt])).toEqual([
    [JOB_KIND.linkAskReminder, NOW + LINK_ASK_REMINDER_MS],
  ]);
});

test("Approve on the page passes the check for that head and those files", async () => {
  const { db, itemId, question } = await reviewing();
  const outcome = await decideLinkAsk(db, {
    questionId: question.id,
    decision: "approve",
    note: null,
    answeredBy: "lead",
    actor,
    now: NOW + 100,
  });
  expect(outcome).toBe("answered");
  expect(await getVisualReview(db, question.id)).toMatchObject({
    outcome: "accepted",
    answeredBy: "lead",
    headCommit: HEAD,
  });
  expect(await db.run((q) => visualReviewApprovalsSteps(q, itemId, "ENG-103"))).toMatchObject([
    { checkId: "visual-proof", evidenceIds: ["ev-1", "ev-2"], approvedBy: "lead", commit: HEAD },
  ]);
  expect(
    await db.run(function* (q) {
      const approvals = yield* visualReviewApprovalsSteps(q, itemId, "ENG-103");
      return yield* dueVisualReviewSteps(q, itemId, [REQUIREMENT], approvals);
    }),
  ).toBeNull();
  expect((await getWorkItem(db, itemId))?.state).toBe("verifying");
  expect((await listJobs(db)).filter((job) => job.queue === JOB_KIND.resume)).toEqual([]);
  const notes = (await listOutbox(db)).filter((row) => row.op === "activity");
  expect(notes.map((row) => (row.payload as { body: string }).body)).toContain(
    "Lea accepted the screens of 4b317d5 in Paws.",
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
    answeredBy: "delegator",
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

test("someone else cannot approve on the page", async () => {
  const { db, question } = await reviewing();
  expect(
    await decideLinkAsk(db, {
      questionId: question.id,
      decision: "approve",
      note: null,
      answeredBy: "someone",
      actor,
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
    answeredBy: "lead",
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
    { itemId, workspaceId: "ws", headCommit: "b".repeat(40), evidenceIds: ["ev-1", "ev-2"] },
    { itemId, workspaceId: "ws", headCommit: HEAD, evidenceIds: ["ev-1"] },
    { itemId: "other", workspaceId: "ws", headCommit: HEAD, evidenceIds: ["ev-1", "ev-2"] },
  ];
  for (const binding of bindings) {
    expect(
      await decideLinkAsk(db, {
        questionId: question.id,
        decision: "changes",
        note: "The Retry button wraps under the row.",
        answeredBy: "lead",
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

test("a Linear reply that says approve requests changes and never approves", async () => {
  const { db, itemId, question } = await reviewing();
  const guided = await guideLinkAsk(db, {
    questionId: question.id,
    eventKey: "activity:reply",
    body: "approve",
    answeredBy: "lead",
    now: NOW + 100,
  });
  expect(guided).toBe(true);
  expect(await getVisualReview(db, question.id)).toMatchObject({
    outcome: "changes_requested",
    feedback: "approve",
  });
  expect(await db.run((q) => visualReviewApprovalsSteps(q, itemId, "ENG-103"))).toEqual([]);
  expect(await getLinkAsk(db, question.id)).toMatchObject({
    closedReason: "guidance",
    decision: null,
  });
  expect((await getWorkItem(db, itemId))?.state).toBe("queued");
  const [resume] = (await listJobs(db)).filter((job) => job.queue === JOB_KIND.resume);
  expect((resume!.payload as { handoff: string }).handoff).toContain(
    "The reviewer requested changes in the visual review of check visual-proof:\napprove",
  );
  const notes = (await listOutbox(db)).filter((row) => row.op === "activity");
  expect(notes.map((row) => (row.payload as { body: string }).body)).toContain(
    VISUAL_REVIEW_REPLY_NOTE,
  );
});

test("a new head closes the open ask unless it has the same patch", async () => {
  const { db, itemId, question } = await reviewing();
  expect(await closeLinkAsksOnHead(db, itemId, "rebased", NOW + 10, [question.id])).toBe(0);
  expect((await getLinkAsk(db, question.id))?.closedAt).toBeNull();
  expect(await closeLinkAsksOnHead(db, itemId, "different", NOW + 20)).toBe(1);
  expect((await getLinkAsk(db, question.id))?.closedReason).toBe("head_moved");
  expect(await findOpenQuestion(db, "ses_1")).toBeNull();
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
    answeredBy: "lead",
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

test("a stage review uses the existing human link and requires exact current evidence", async () => {
  const { db, itemId, question } = await reviewing(true);
  const approved = (head = HEAD, evidence = refs()) =>
    db.run((q) => stageReviewApprovedSteps(q, itemId, "visual-proof", head, evidence));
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
      answeredBy: "someone",
      actor,
      now: NOW + 60,
    }),
  ).toBe("forbidden");
  expect(await approved()).toBe(false);
  expect(
    await decideLinkAsk(db, {
      questionId: question.id,
      decision: "approve",
      note: null,
      answeredBy: "lead",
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
  expect(await approved(HEAD, refs().slice(0, 1))).toBe(false);
  expect(
    await approved(
      HEAD,
      refs().map((ref) => ({ ...ref, sha256: "f".repeat(64) })),
    ),
  ).toBe(false);
});

test("a stage carries only exact image hashes into a new head and asks when one changes", async () => {
  const { db, itemId, question } = await reviewing(true);
  expect(
    await decideLinkAsk(db, {
      questionId: question.id,
      decision: "approve",
      note: null,
      answeredBy: "lead",
      actor,
      now: NOW + 100,
    }),
  ).toBe("answered");
  const item = (await getWorkItem(db, itemId))!;
  const next = async (head: string, prefix: string, changed = false) => {
    const evidence = [];
    for (const [index, old] of refs().entries()) {
      const id = prefix + index;
      const sha256 = changed && index === 1 ? "f".repeat(64) : old.sha256;
      await saveEvidence(db, {
        id,
        itemId,
        runId: item.currentRunId!,
        checkId: "visual-proof",
        attempt: 2,
        mediaType: "image/png",
        sizeBytes: 10,
        sha256,
        displayName: index === 0 ? "Settings · Audit · 1440px" : "Settings · Audit · 390px",
        headCommit: head,
        createdAt: NOW + 200,
      });
      evidence.push({ id, sha256 });
    }
    const asked = await openStageReview(db, {
      item,
      checks: [
        {
          id: "visual-proof",
          kind: "verify",
          state: "missing",
          message: "Screens differ",
          stage: {
            displayName: "Screenshots",
            stageId: "screenshots",
            visualReview: true,
            findings: [],
            evidence,
          },
        },
      ],
      sessionId: "ses_1",
      publicUrl: "https://paws.example/",
      base: "base",
      head,
      now: NOW + 300,
    });
    return { asked, evidence };
  };
  const identical = await next("new-head", "same");
  expect(identical.asked).toBe(false);
  expect(
    await db.run((q) =>
      stageReviewApprovedSteps(q, itemId, "visual-proof", "new-head", identical.evidence),
    ),
  ).toBe(true);
  expect(await findOpenQuestion(db, "ses_1")).toBeNull();
  const different = await next("another-head", "changed", true);
  expect(different.asked).toBe(true);
  const pending = (await findOpenQuestion(db, "ses_1"))!;
  const review = await getVisualReview(db, pending.id);
  expect(review?.evidenceIds).toEqual(different.evidence.map(({ id }) => id));
  expect(review?.carried.map(({ evidenceId }) => evidenceId)).toEqual(["changed0"]);
  expect(
    await db.run((q) =>
      stageReviewApprovedSteps(q, itemId, "visual-proof", "another-head", different.evidence),
    ),
  ).toBe(false);
});
