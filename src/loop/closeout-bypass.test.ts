import { afterEach, expect, test } from "bun:test";
import { JOB_KIND, type BypassRequest } from "../core";
import {
  applyWorkItemEvent,
  beginImplementRun,
  getLinkAsk,
  getWorkItem,
  listCloseoutBypassChecks,
  listCloseoutRecoveries,
  listJobs,
  saveCheckpoint,
  type Db,
} from "../db";
import { bypassSummary } from "../closeout";
import { findOpenQuestion, getQuestion, pawsAnswererId } from "../questions";
import { askCloseoutHelp } from "./closeout-help";
import { recoveryOptions } from "./closeout-recovery";
import { decideLinkAsk, reverifyBypassedSteps, type LinkAskEffects } from "./link-ask";
import { tempStore } from "../../test/pglite";
import { addTestMember, insertSavedWork } from "../../test/saved-work-item";
import { TEST_STARTER, TEST_WORKSPACE } from "../../test/start-work";

const NOW = 1_700_000_000_000;
const HEAD = "7f65200aa1b2c3d4e5f6";
const LINK = "https://paws.example/dashboard/issues/PAS-633#closeout";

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

type Checks = NonNullable<Parameters<typeof askCloseoutHelp>[3]["checks"]>;

async function blocked(
  publicUrl: string | null = "https://paws.example",
  more: Checks = [],
  requested?: BypassRequest,
) {
  const { db, close } = await tempStore();
  open.push(close);
  const item = await insertSavedWork(db, { id: "PAS-633", title: "Signed URLs", now: NOW - 20 });
  await addTestMember(db, "colleague", NOW);
  await beginImplementRun(db, item.id, NOW - 10);
  await applyWorkItemEvent(db, item.id, "turn_ended");
  await saveCheckpoint(db, item.id, {
    phase: "verifying",
    baseSha: "base",
    wipCommit: HEAD,
  });
  await askCloseoutHelp(
    db,
    item.sessionId,
    {
      itemId: item.id,
      taskId: "PAS-633",
      base: "base",
      head: HEAD,
      policyDigest: "sha256:0eadf4c",
      failedChecks: ["independent-review", "test", ...more.map(({ id }) => id)],
      retryBaseline: ["test:1"],
      summary: "Closeout: exhausted",
    },
    {
      now: NOW,
      publicUrl,
      checks: [
        { id: "lint", kind: "command", state: "passed", attempt: 1, message: "exited 0" },
        {
          id: "independent-review",
          kind: "review",
          state: "failed",
          attempt: 1,
          message: "review findings block",
        },
        { id: "test", kind: "command", state: "exhausted", attempt: 3, message: "exited 1" },
        ...more,
      ],
      ...(requested ? { requested } : {}),
    },
  );
  const question = (await findOpenQuestion(db, item.sessionId))!;
  return { db, itemId: item.id, question };
}

const actor = { workspaceId: TEST_WORKSPACE, userId: TEST_STARTER, name: "Ada" };
const starter = pawsAnswererId(TEST_STARTER);
const effects: LinkAskEffects = { bypass: reverifyBypassedSteps };

test("Closeout help is a bypass link ask with the failed checks of the head", async () => {
  const { db, itemId, question } = await blocked();
  expect(question.kind).toBe("link");
  expect(await getLinkAsk(db, question.id)).toMatchObject({
    kind: "bypass",
    headCommit: HEAD,
    link: LINK,
  });
  expect(question.body).toContain(`Decide in Paws: ${LINK}`);
  expect(question.body).toContain("2 checks failed (independent-review, test)");
  expect(question.body).not.toContain("/paws bypass");
  expect((await listCloseoutRecoveries(db, itemId))[0]?.questionId).toBe(question.id);
  expect(
    (await listCloseoutBypassChecks(db, question.id)).map(({ checkId, kind, state, attempt }) => ({
      checkId,
      kind,
      state,
      attempt,
    })),
  ).toEqual([
    { checkId: "independent-review", kind: "review", state: "failed", attempt: 1 },
    { checkId: "test", kind: "command", state: "exhausted", attempt: 3 },
  ]);
  expect((await getWorkItem(db, itemId))?.state).toBe("awaiting_input");
});

test("a bypass an agent asked for is the same link ask, with the agent's reason", async () => {
  const { db, question } = await blocked(undefined, [], {
    checks: ["independent-review", "test"],
    reason: "Both fail on main too.",
  });
  expect(question.kind).toBe("link");
  expect(question.body).toContain(
    "The agent asks to bypass independent-review, test on 7f65200: Both fail on main too.",
  );
  const checks = await listCloseoutBypassChecks(db, question.id);
  expect(checks.map(({ checkId }) => checkId)).toEqual(["independent-review", "test"]);
  expect(checks.every(({ approvedAt }) => approvedAt === null)).toBe(true);
});

test("bypassing from the page writes the rows and verifies the same head again", async () => {
  const { db, itemId, question } = await blocked();
  expect(
    await decideLinkAsk(
      db,
      {
        questionId: question.id,
        decision: "approve",
        note: null,
        bypasses: [{ checkId: "independent-review", reason: " Smoke run moved to PAS-744. " }],
        answeredBy: starter,
        actor,
        now: NOW + 100,
      },
      effects,
    ),
  ).toBe("answered");
  expect(await getWorkItem(db, itemId)).toMatchObject({
    state: "verifying",
    checkpoint: { phase: "verifying", baseSha: "base", wipCommit: HEAD },
  });
  expect((await listJobs(db)).map((job) => [job.queue, job.jobKey])).toContainEqual([
    JOB_KIND.reverify,
    `closeout-bypass:${question.id}`,
  ]);
  expect((await listJobs(db)).some((job) => job.queue === JOB_KIND.resume)).toBe(false);
  expect((await listCloseoutBypassChecks(db, question.id))[0]).toMatchObject({
    checkId: "independent-review",
    reason: "Smoke run moved to PAS-744.",
    approvedBy: starter,
    approvedByName: "Ada",
    approvedAt: NOW + 100,
  });
  expect((await listCloseoutBypassChecks(db, question.id))[1]?.approvedAt).toBeNull();
  const { bypasses, rulesAllowedAt } = await recoveryOptions(db, itemId);
  // Why: Runner 0.1.156 refuses checks without rules first, and the work would only wait.
  expect(rulesAllowedAt).toEqual([]);
  expect(bypasses).toEqual([
    {
      questionId: question.id,
      taskId: "PAS-633",
      base: "base",
      head: HEAD,
      policyDigest: "sha256:0eadf4c",
      checkIds: ["independent-review"],
      actor: starter,
      actorName: "Ada",
      reason: "Smoke run moved to PAS-744.",
      at: NOW + 100,
    },
  ]);
  expect(await audit(db)).toEqual([
    {
      userId: TEST_STARTER,
      action: "decision.bypass.approve",
      subject: "PAS-633 · 7f65200 · independent-review: Smoke run moved to PAS-744.",
    },
  ]);
  expect(bypassSummary(bypasses)).toBe(
    [
      "Bypassed checks:",
      `- independent-review: Smoke run moved to PAS-744. — approved by Ada in Paws for head ${HEAD} and policy sha256:0eadf4c (question ${question.id}).`,
    ].join("\n"),
  );
});

test("a bypass needs offered checks, each once, each with a reason", async () => {
  const { db, itemId, question } = await blocked();
  for (const bypasses of [
    [],
    [{ checkId: "lint", reason: "Passed anyway" }],
    [{ checkId: "test", reason: "  " }],
    [
      { checkId: "test", reason: "Flaky" },
      { checkId: "test", reason: "Flaky" },
    ],
  ])
    expect(
      await decideLinkAsk(
        db,
        {
          questionId: question.id,
          decision: "approve",
          note: "Bypass it",
          bypasses,
          answeredBy: starter,
          actor,
          now: NOW + 100,
        },
        effects,
      ),
    ).toBe("rejected");
  expect((await getQuestion(db, question.id))?.status).toBe("open");
  expect((await getWorkItem(db, itemId))?.state).toBe("awaiting_input");
  expect((await recoveryOptions(db, itemId)).bypasses).toEqual([]);
});

test("a member who neither started the work nor is an admin cannot bypass", async () => {
  const { db, itemId, question } = await blocked();
  expect(
    await decideLinkAsk(
      db,
      {
        questionId: question.id,
        decision: "approve",
        note: null,
        bypasses: [{ checkId: "test", reason: "Looks fine to me" }],
        answeredBy: pawsAnswererId("colleague"),
        actor: { ...actor, userId: "colleague", name: "colleague" },
        now: NOW + 100,
      },
      effects,
    ),
  ).toBe("forbidden");
  expect((await getQuestion(db, question.id))?.status).toBe("open");
  expect(
    (await listCloseoutBypassChecks(db, question.id)).every((check) => !check.approvedBy),
  ).toBe(true);
  expect((await recoveryOptions(db, itemId)).bypasses).toEqual([]);
});

test("guidance from the page restarts the agent and authorizes a new round", async () => {
  const { db, itemId, question } = await blocked();
  expect(
    await decideLinkAsk(
      db,
      {
        questionId: question.id,
        decision: "changes",
        note: "Record the smoke run instead.",
        answeredBy: starter,
        actor,
        now: NOW + 100,
      },
      effects,
    ),
  ).toBe("answered");
  expect((await getWorkItem(db, itemId))?.state).toBe("queued");
  const resume = (await listJobs(db)).find((job) => job.queue === JOB_KIND.resume)!;
  expect((resume.payload as { handoff: string }).handoff).toContain(
    "Record the smoke run instead.",
  );
  expect(await recoveryOptions(db, itemId)).toEqual({
    retryBaseline: ["test:1"],
    bypasses: [],
    rulesAllowedAt: [],
  });
});

test("only a rule that a person let pass counts as allowed at its commit", async () => {
  const { db, itemId, question } = await blocked(undefined, [
    { id: "plain-words", kind: "rule", state: "failed", attempt: 1, message: "3 findings" },
  ]);
  const decision = {
    ...{ questionId: question.id, decision: "approve" as const, note: null },
    bypasses: [{ checkId: "plain-words", reason: "Quoted text" }],
    ...{ answeredBy: starter, actor, now: NOW + 100 },
  };
  expect((await recoveryOptions(db, itemId)).rulesAllowedAt).toEqual([]);
  expect(await decideLinkAsk(db, decision, effects)).toBe("answered");
  expect((await recoveryOptions(db, itemId)).rulesAllowedAt).toEqual([HEAD]);
});

test("without a public link, Closeout help is a question that cannot bypass", async () => {
  const { db, question } = await blocked(null);
  expect(question.kind).toBe("closeout-help");
  expect(await getLinkAsk(db, question.id)).toBeNull();
  expect(question.body).toContain("A reply here cannot bypass a check.");
  expect(question.body).not.toContain("/paws bypass");
});
