import { afterEach, expect, test } from "bun:test";
import { JOB_KIND } from "../core";
import {
  applyWorkItemEvent,
  beginImplementRun,
  getLinkAsk,
  getWorkItem,
  listCloseoutBypassChecks,
  listJobs,
  saveCheckpoint,
} from "../db";
import { findOpenQuestion, getQuestion, pawsAnswererId } from "../questions";
import { askCloseoutHelp } from "./closeout-help";
import { recoveryOptions } from "./closeout-recovery";
import { decideLinkAsk, reverifyBypassedSteps, type LinkAskEffects } from "./link-ask";
import { tempStore } from "../../test/pglite";
import { addTestMember, insertSavedWork } from "../../test/saved-work-item";
import { postedTexts, TEST_STARTER, TEST_WORKSPACE } from "../../test/start-work";

const NOW = 1_700_000_000_000;
const HEAD = "7f65200aa1b2c3d4e5f6";
const LINK = "https://paws.example/dashboard/issues/PAS-633#rule";
const FEEDBACK =
  "Closeout rejected at 7f65200aa1b2c3d4e5f6.\n- api-contract (rule): failed — probe exited 1; P1 finding\n\napi-contract output:\nremoved field Task.title";

const open: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

async function held(publicUrl: string | null = "https://paws.example") {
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
      failedChecks: ["api-contract"],
      retryBaseline: ["api-contract:1"],
      summary: "Closeout: exhausted",
    },
    {
      now: NOW,
      publicUrl,
      reason: "rule_approval",
      rules: [
        {
          id: "api-contract",
          summary: "No removed field or route, new required input, or narrowed type.",
          message: "probe exited 1; P1 finding",
          attempt: 1,
          feedback: FEEDBACK,
        },
      ],
      checks: [
        {
          id: "api-contract",
          kind: "rule",
          state: "failed",
          attempt: 1,
          message: "probe exited 1; P1 finding",
        },
      ],
    },
  );
  const question = (await findOpenQuestion(db, item.sessionId))!;
  return { db, itemId: item.id, question };
}

const actor = { workspaceId: TEST_WORKSPACE, userId: TEST_STARTER, name: "Ada" };
const starter = pawsAnswererId(TEST_STARTER);
const effects: LinkAskEffects = { rule: reverifyBypassedSteps };

test("a broken approve rule is a rule link ask with its summary and the link", async () => {
  const { db, itemId, question } = await held();
  expect((await getWorkItem(db, itemId))?.state).toBe("awaiting_input");
  expect(question.kind).toBe("link");
  expect(await getLinkAsk(db, question.id)).toMatchObject({
    kind: "rule",
    headCommit: HEAD,
    link: LINK,
  });
  expect(question.body).toContain("**A rule broke on 7f65200 and needs your decision.**");
  expect(question.body).toContain(
    "Rule api-contract broke: No removed field or route, new required input, or narrowed type. Finding: probe exited 1; P1 finding.",
  );
  expect(question.body).toContain(`Decide in Paws: ${LINK}`);
  expect(question.options).toContain("Approve the rule break on 7f65200");
  expect(question.body).not.toContain("removed field Task.title");
  expect(await listCloseoutBypassChecks(db, question.id)).toMatchObject([
    { checkId: "api-contract", kind: "rule", state: "failed", attempt: 1, message: FEEDBACK },
  ]);
  expect((await listJobs(db)).some((job) => job.queue === JOB_KIND.resume)).toBe(false);
});

test("Approve records who and why and verifies the same head again", async () => {
  const { db, itemId, question } = await held();
  expect(
    await decideLinkAsk(
      db,
      {
        questionId: question.id,
        decision: "approve",
        note: " The contract change is intended for v2. ",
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
    reason: "The contract change is intended for v2.",
    approvedBy: starter,
    approvedByName: "Ada",
    approvedAt: NOW + 100,
  });
  expect((await recoveryOptions(db, itemId)).bypasses).toEqual([
    {
      questionId: question.id,
      taskId: "PAS-633",
      base: "base",
      head: HEAD,
      policyDigest: "sha256:0eadf4c",
      checkIds: ["api-contract"],
      actor: starter,
      actorName: "Ada",
      reason: "The contract change is intended for v2.",
    },
  ]);
  const audit = await db.run((q) =>
    q.all(
      q.orm
        .select({
          action: q.t.workspaceAccessAudit.action,
          subject: q.t.workspaceAccessAudit.subject,
        })
        .from(q.t.workspaceAccessAudit),
    ),
  );
  expect(audit).toEqual([
    {
      action: "decision.rule.approve",
      subject: "PAS-633 · 7f65200 · The contract change is intended for v2.",
    },
  ]);
  expect((await postedTexts(db)).map(({ body }) => body)).toEqual([
    "Ada approved the rule break on 7f65200 in Paws: The contract change is intended for v2.",
  ]);
});

test("Approve needs a reason and a person who may decide", async () => {
  const { db, itemId, question } = await held();
  for (const note of [null, "  "])
    expect(
      await decideLinkAsk(
        db,
        {
          questionId: question.id,
          decision: "approve",
          note,
          answeredBy: starter,
          actor,
          now: NOW,
        },
        effects,
      ),
    ).toBe("rejected");
  expect(
    await decideLinkAsk(
      db,
      {
        questionId: question.id,
        decision: "approve",
        note: "Fine by me",
        answeredBy: pawsAnswererId("colleague"),
        actor: { ...actor, userId: "colleague", name: "colleague" },
        now: NOW,
      },
      effects,
    ),
  ).toBe("forbidden");
  expect((await getQuestion(db, question.id))?.status).toBe("open");
  expect((await getWorkItem(db, itemId))?.state).toBe("awaiting_input");
  expect((await recoveryOptions(db, itemId)).bypasses).toEqual([]);
});

test("Send back restarts the agent with the finding", async () => {
  const { db, itemId, question } = await held();
  expect(
    await decideLinkAsk(
      db,
      {
        questionId: question.id,
        decision: "changes",
        note: "Keep Task.title; add the new field beside it.",
        answeredBy: starter,
        actor,
        now: NOW + 100,
      },
      effects,
    ),
  ).toBe("answered");
  expect((await getWorkItem(db, itemId))?.state).toBe("queued");
  const handoff = (
    (await listJobs(db)).find((job) => job.queue === JOB_KIND.resume)!.payload as {
      handoff: string;
    }
  ).handoff;
  expect(handoff).toContain("Keep Task.title; add the new field beside it.");
  expect(handoff).toContain("removed field Task.title");
  expect(handoff).toContain("api-contract (rule): failed");
  expect((await listJobs(db)).some((job) => job.queue === JOB_KIND.reverify)).toBe(false);
  expect(await recoveryOptions(db, itemId)).toEqual({
    retryBaseline: ["api-contract:1"],
    bypasses: [],
  });
});

test("without a public link the rule is a question that cannot approve it", async () => {
  const { db, itemId, question } = await held(null);
  expect(question.kind).toBe("closeout-help");
  expect(await getLinkAsk(db, question.id)).toBeNull();
  expect((await getWorkItem(db, itemId))?.state).toBe("awaiting_input");
});
