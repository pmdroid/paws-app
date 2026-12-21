import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { FakeClock, JOB_KIND } from "../core";
import {
  JobLoop,
  OutboxDispatcher,
  applyWorkItemEvent,
  beginImplementRun,
  getLinkAsk,
  getWorkItem,
  insertQueuedItem,
  listJobs,
  listOutbox,
  syncWorkspaceMember,
  type Db,
  type WorkItemRecord,
} from "../db";
import {
  LINK_ASK_ANSWER_PATH,
  QUESTION_ANSWER_PATH,
  SESSION_TIMELINE_PATH,
  getQuestion,
  handleLinkAskAnswer,
  handleQuestionAnswer,
  handleSessionTimeline,
  type SessionTimeline,
} from "../questions";
import { askCloseoutHelp } from "./closeout-help";
import { askWithLinkSteps, remindLinkAsk } from "./link-ask";
import { attachOrchestrator } from "./orchestrator";
import { holdAtSpendSteps } from "./spend-budget";
import { askForVisualReviewSteps } from "./visual-review";
import { seed } from "../../test/pglite-fixtures";
import { tempStore } from "../../test/pglite";

const NOW = 1_700_000_000_000;
const HEAD = "7f65200aa1b2c3d4e5f6";
const PUBLIC_URL = "https://paws.example/";
const STARTER = "user-starter";
const ADMIN = "user-admin";
const MEMBER = "user-member";

const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

/**
 * A workspace with no Linear organization and three members: the person who starts the work,
 * an admin and another member. They sign in with GitHub; none has a Linear account.
 */
async function workspace(db: Db) {
  await seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "ws", linearOrganizationId: null, name: "Kyku", createdAt: NOW }),
    (q) =>
      q.orm.insert(q.t.workspaceUser).values([
        { id: STARTER, githubId: 101, name: "Sam", email: "sam@example.com" },
        { id: ADMIN, githubId: 102, name: "Ada", email: "ada@example.com" },
        { id: MEMBER, githubId: 103, name: "Pat", email: "pat@example.com" },
      ]),
  );
  for (const userId of [STARTER, ADMIN, MEMBER])
    await syncWorkspaceMember(db, {
      workspaceId: "ws",
      userId,
      role: userId === ADMIN ? "admin" : "member",
      active: true,
      teamIds: [],
      now: NOW,
    });
}

/** Work started in Paws with no issue: no Linear issue, no Linear session, its own Paws session. */
async function noIssueItem(state: "running" | "verifying" = "verifying") {
  const { db, close } = await tempStore();
  open.push(close);
  await workspace(db);
  await insertQueuedItem(db, { id: "native-1", title: "Sort widgets" });
  await seed(db, (q) =>
    q.orm
      .update(q.t.workItem)
      .set({
        linearIssueId: null,
        linearIdentifier: null,
        sessionKey: null,
        issueProvider: null,
        issueExternalId: null,
        issueKey: null,
        pawsKey: "PAWS-1",
        ownerUserId: STARTER,
      })
      .where(eq(q.t.workItem.id, "native-1")),
  );
  const { run } = await beginImplementRun(db, "native-1", NOW - 10);
  if (state === "verifying") await applyWorkItemEvent(db, "native-1", "turn_ended");
  const item = (await getWorkItem(db, "native-1"))!;
  expect(item).toMatchObject({ issue: null, linearIssueId: null, sessionKey: null });
  return { db, item, runId: run.id };
}

function orchestratorFor(db: Db) {
  const clock = new FakeClock(NOW + 1_000);
  return attachOrchestrator({
    store: db,
    jobs: new JobLoop(db, clock),
    outbox: new OutboxDispatcher(db, clock),
    pawsRoot: "/tmp/paws-ask-without-issue",
    tracker: null,
    clock,
  });
}

async function sessionPage(db: Db, item: WorkItemRecord, userId = STARTER) {
  const response = await handleSessionTimeline(
    new Request(`https://paws.example${SESSION_TIMELINE_PATH}?item=${item.id}`),
    { store: db, principal: { workspaceId: "ws", userId }, sessionIds: [] },
  );
  expect(response?.status).toBe(200);
  return (await response!.json()) as SessionTimeline;
}

/** Nothing for a Linear agent session waits in the outbox. */
async function nothingForLinear(db: Db) {
  expect(
    (await listOutbox(db)).filter((row) => row.target === "linear" && row.status === "pending"),
  ).toEqual([]);
}

const LINK_KINDS = ["bypass", "rule", "question", "rounds", "risk"] as const;

for (const kind of LINK_KINDS)
  test(`a ${kind} link ask on work with no issue opens on its Paws session`, async () => {
    const { db, item, runId } = await noIssueItem();
    const { question, linkAsk } = await db.transaction((q) =>
      askWithLinkSteps(q, {
        item,
        runId,
        kind,
        head: HEAD,
        detail: "independent-review failed (P1, docs/smoke-test.md).",
        failedChecks: ["independent-review"],
        ...(kind === "rounds"
          ? {
              rounds: {
                rounds: [],
                open: [],
                bugClass: null,
                limit: 4,
                handoff: "Fix the findings.",
              },
            }
          : {}),
        publicUrl: PUBLIC_URL,
        now: NOW,
      }),
    );
    expect(question).toMatchObject({ kind: "link", sessionId: item.sessionId, status: "open" });
    expect(linkAsk).toMatchObject({ kind, itemId: item.id, headCommit: HEAD });
    expect((await getWorkItem(db, item.id))?.state).toBe("awaiting_input");
    const page = await sessionPage(db, item);
    expect(page).toMatchObject({ sessionId: item.sessionId, pawsOnly: true });
    expect(page.openQuestionId).toBe(question.id);
    expect(page.questions.map((entry) => entry.id)).toEqual([question.id]);
    // No Linear session to remind in: the ask stays on the Paws session page.
    expect(await remindLinkAsk(db, question.id, NOW + 1)).toBe(false);
    await nothingForLinear(db);
  });

test("a spend link ask on work with no issue opens on its Paws session", async () => {
  const { db, item } = await noIssueItem("running");
  const spend = {
    spentUsd: 12,
    runs: 2,
    budgetUsd: 10,
    stepUsd: 5,
    grantedUsd: 0,
    held: { reason: "findings" as const, handoff: "Fix.", payload: { fixRounds: 0 } },
  };
  const held = await db.transaction((q) =>
    holdAtSpendSteps(q, {
      itemId: item.id,
      version: item.version,
      spend,
      publicUrl: PUBLIC_URL,
      now: NOW,
    }),
  );
  expect(held).toBe(true);
  const page = await sessionPage(db, item);
  expect(page.openQuestionId).not.toBeNull();
  expect(await getLinkAsk(db, page.openQuestionId!)).toMatchObject({ kind: "spend" });
  expect(await getQuestion(db, page.openQuestionId!)).toMatchObject({
    sessionId: item.sessionId,
    status: "open",
  });
  await nothingForLinear(db);
});

test("the visual review asks on work with no issue instead of posting that it needs a link", async () => {
  const { db, item, runId } = await noIssueItem();
  const asked = await db.transaction((q) =>
    askForVisualReviewSteps(q, {
      item,
      runId,
      sessionId: item.sessionId,
      checkId: "visual-proof",
      evidenceIds: ["ev-1"],
      base: "base",
      head: HEAD,
      publicUrl: PUBLIC_URL,
      now: NOW,
    }),
  );
  expect(asked).toBe(true);
  const page = await sessionPage(db, item);
  expect(page.openQuestionId).not.toBeNull();
  expect(await getLinkAsk(db, page.openQuestionId!)).toMatchObject({ kind: "screenshots" });
  // A pending human check: the item keeps verifying while the person looks at the screens.
  expect((await getWorkItem(db, item.id))?.state).toBe("verifying");
  await nothingForLinear(db);
});

test("Closeout help on work with no issue asks on its Paws session and the starter's answer resumes it", async () => {
  const { db, item } = await noIssueItem();
  await askCloseoutHelp(
    db,
    item.sessionId,
    {
      itemId: item.id,
      taskId: item.id,
      base: "base",
      head: HEAD,
      policyDigest: "",
      retryBaseline: [],
      failedChecks: [],
      summary: "Closeout: blocked\nVerification has waited 30 minutes for the runner.",
    },
    { now: NOW, reason: "closeout_help", version: (await getWorkItem(db, item.id))!.version },
  );
  expect((await getWorkItem(db, item.id))?.state).toBe("awaiting_input");
  const page = await sessionPage(db, item);
  const questionId = page.openQuestionId!;
  expect(await getQuestion(db, questionId)).toMatchObject({
    kind: "closeout-help",
    sessionId: item.sessionId,
    status: "open",
  });
  const orchestrator = orchestratorFor(db);
  const response = await handleQuestionAnswer(
    new Request(`https://paws.example${QUESTION_ANSWER_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ questionId, answer: "The runner is back; try again." }),
    }),
    {
      store: db,
      principal: { workspaceId: "ws", userId: STARTER },
      sessionIds: [],
      submit: (input) => orchestrator.answerFromPaws(input),
      now: () => NOW + 5,
    },
  );
  expect(response?.status).toBe(200);
  expect(await getQuestion(db, questionId)).toMatchObject({
    status: "answered",
    answeredBy: `paws:${STARTER}`,
  });
  expect((await getWorkItem(db, item.id))?.state).not.toBe("awaiting_input");
  expect((await listJobs(db)).some((job) => job.queue === JOB_KIND.resume)).toBe(true);
  await nothingForLinear(db);
});

test("a Closeout bypass on work with no issue is a link ask the admin decides on the item page", async () => {
  const { db, item } = await noIssueItem();
  await askCloseoutHelp(
    db,
    item.sessionId,
    {
      itemId: item.id,
      taskId: item.id,
      base: "base",
      head: HEAD,
      policyDigest: "",
      retryBaseline: [],
      failedChecks: ["independent-review"],
      summary: "Closeout: failed\nindependent-review failed.",
    },
    { now: NOW, publicUrl: PUBLIC_URL },
  );
  const questionId = (await sessionPage(db, item)).openQuestionId!;
  expect(await getLinkAsk(db, questionId)).toMatchObject({ kind: "bypass" });
  const orchestrator = orchestratorFor(db);
  const decide = (userId: string) =>
    handleLinkAskAnswer(
      new Request(`https://paws.example${LINK_ASK_ANSWER_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          questionId,
          decision: "approve",
          bypasses: [{ checkId: "independent-review", reason: "Flaky reviewer, checked by hand." }],
        }),
      }),
      {
        store: db,
        principal: { workspaceId: "ws", userId },
        sessionIds: [],
        submit: (input) => orchestrator.decideLinkAsk(input),
        now: () => NOW + 5,
      },
    );
  expect((await decide(MEMBER))?.status).toBe(403);
  expect((await getQuestion(db, questionId))?.status).toBe("open");
  expect((await decide(ADMIN))?.status).toBe(200);
  expect(await getQuestion(db, questionId)).toMatchObject({
    status: "answered",
    answeredBy: `paws:${ADMIN}`,
  });
  expect((await listJobs(db)).some((job) => job.queue === JOB_KIND.reverify)).toBe(true);
  await nothingForLinear(db);
});

/** Work with no issue waiting on a Closeout help question, and a way to answer it as someone. */
async function waitingOnHelp() {
  const { db, item } = await noIssueItem();
  await askCloseoutHelp(
    db,
    item.sessionId,
    {
      itemId: item.id,
      taskId: item.id,
      base: "base",
      head: HEAD,
      policyDigest: "",
      retryBaseline: [],
      failedChecks: [],
      summary: "Closeout: blocked\nThe runner is away.",
    },
    { now: NOW, version: item.version },
  );
  const questionId = (await sessionPage(db, item)).openQuestionId!;
  const orchestrator = orchestratorFor(db);
  const answer = (userId: string) =>
    handleQuestionAnswer(
      new Request(`https://paws.example${QUESTION_ANSWER_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ questionId, answer: "Retry" }),
      }),
      {
        store: db,
        principal: { workspaceId: "ws", userId },
        sessionIds: [],
        submit: (input) => orchestrator.answerFromPaws(input),
        now: () => NOW + 5,
      },
    );
  const refusals = () =>
    db.run((q) =>
      q.all(
        q.orm
          .select({ userId: q.t.workspaceAccessAudit.userId })
          .from(q.t.workspaceAccessAudit)
          .where(eq(q.t.workspaceAccessAudit.action, "question.refused")),
      ),
    );
  return { db, questionId, answer, refusals };
}

for (const [who, userId] of [
  ["the person who started it", STARTER],
  ["a workspace admin", ADMIN],
] as const)
  test(`${who} answers a question about work with no issue; another member is refused`, async () => {
    const { db, questionId, answer, refusals } = await waitingOnHelp();
    expect((await answer(MEMBER))?.status).toBe(403);
    expect((await getQuestion(db, questionId))?.status).toBe("open");
    expect(await refusals()).toEqual([{ userId: MEMBER }]);
    expect((await answer(userId))?.status).toBe(200);
    expect(await getQuestion(db, questionId)).toMatchObject({
      status: "answered",
      answeredBy: `paws:${userId}`,
    });
  });
