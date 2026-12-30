import { fixtureRepositoryConfig } from "./fixture-agents";
import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { FakeClock, JOB_KIND } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  applyWorkItemEvent,
  beginImplementRun,
  getWorkItem,
  insertQueuedItem,
  listJobs,
  syncWorkspaceMember,
  type Db,
} from "../src/db";
import { EXECUTION_CONTROL_JOB, createExecutionControls } from "../src/execution-controls";
import { attachOrchestrator } from "../src/loop";
import {
  LINK_ASK_ANSWER_PATH,
  NEEDS_INPUT_PATH,
  QUESTION_ANSWER_JOB,
  QUESTION_ANSWER_PATH,
  getQuestion,
  handleLinkAskAnswer,
  handleNeedsInput,
  handleQuestionAnswer,
  runQueuedAnswer,
} from "../src/questions";
import {
  SESSION_MESSAGE_JOB,
  SESSION_MESSAGE_PATH,
  handleSessionMessage,
  runQueuedSessionMessage,
  type SendSessionMessage,
} from "../src/session-controls";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { openLinkAskPg, openQuestionPg } from "./questions";

const NOW = 1_700_000_000_000;
type Person = { workspaceId: string; userId: string };
const SAM: Person = { workspaceId: "ws", userId: "sam" };
const PAT: Person = { workspaceId: "ws", userId: "pat" };
const OLGA: Person = { workspaceId: "other", userId: "olga" };

async function addWorkspace(db: Db, id: string) {
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workspace)
      .values({ id, linearOrganizationId: `org-${id}`, name: id, createdAt: NOW }),
  );
}

async function addMember(db: Db, person: Person, role: "admin" | "member", active = true) {
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workspaceUser)
      .values({
        id: person.userId,
        linearUserId: `linear-${person.userId}`,
        name: person.userId,
        email: `${person.userId}@example.com`,
      })
      .onConflictDoNothing(),
  );
  await syncWorkspaceMember(db, { ...person, role, active, teamIds: [], now: NOW });
}

async function twoWorkspaces(db: Db) {
  await addWorkspace(db, "ws");
  await addWorkspace(db, "other");
  await addMember(db, SAM, "admin");
  await addMember(db, PAT, "member");
  await addMember(db, OLGA, "admin");
}

async function pawsWork(db: Db, id: string, start = true, owner: string | null = SAM.userId) {
  await insertQueuedItem(db, { id, title: "Sort widgets" });
  await seed(db, (q) =>
    q.orm
      .update(q.t.workItem)
      .set({
        linearIssueId: null,
        linearIdentifier: null,
        sessionKey: null,
        ownerUserId: owner,
      })
      .where(eq(q.t.workItem.id, id)),
  );
  if (start)
    await seed(db, (q) =>
      q.orm.insert(q.t.workStart).values({
        itemId: id,
        workspaceId: SAM.workspaceId,
        idempotencyKey: id,
        mode: "code",
        proposedBy: SAM.userId,
        proposedAt: NOW,
        startedBy: SAM.userId,
        startedAt: NOW,
      }),
    );
  await beginImplementRun(db, id, NOW - 10);
  return (await getWorkItem(db, id))!;
}

function orchestratorFor(db: Db) {
  const clock = new FakeClock(NOW + 1_000);
  return attachOrchestrator({
    readRepositoryConfig: fixtureRepositoryConfig,
    store: db,
    jobs: new JobLoop(db, clock),
    outbox: new OutboxDispatcher(db, clock),
    pawsRoot: "/tmp/paws-work-workspace",
    clock,
  });
}

const post = (path: string, body: Record<string, unknown>) =>
  new Request(`https://paws.example${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const messageAs = async (
  db: Db,
  principal: Person,
  itemId: string,
  send: SendSessionMessage,
  queue = false,
) =>
  (await handleSessionMessage(
    post(SESSION_MESSAGE_PATH, {
      itemId,
      message: "Check the tests",
      requestId: `r-${principal.userId}${queue ? "-queued" : ""}`,
    }),
    { store: db, principal, sessionIds: [], send, queue, now: () => NOW + 5 },
  ))!;

async function queuedByOlga(db: Db, queue: string) {
  const job = (await listJobs(db)).find((row) => row.queue === queue)!;
  expect(job).toBeDefined();
  return { ...job, payload: { ...(job.payload as Record<string, unknown>), ...OLGA } };
}

test("only members of the workspace the work belongs to message its session", async () => {
  const { db, close } = await tempStore();
  try {
    await twoWorkspaces(db);
    const item = await pawsWork(db, "native-1");
    const sent: string[] = [];
    const send: SendSessionMessage = async (input) => {
      sent.push(input.actorId);
      return "sent";
    };

    expect((await messageAs(db, OLGA, item.id, send)).status).toBe(404);
    expect((await messageAs(db, OLGA, item.id, send, true)).status).toBe(404);
    expect(sent).toEqual([]);

    expect((await messageAs(db, PAT, item.id, send)).status).toBe(200);
    expect(sent).toEqual(["paws:pat"]);

    // Invariant: The worker checks the sender's workspace again before it delivers a queued message.
    expect((await messageAs(db, PAT, item.id, send, true)).status).toBe(202);
    const job = await queuedByOlga(db, SESSION_MESSAGE_JOB);
    expect(await runQueuedSessionMessage(db, job, send, () => NOW + 6)).toBe("rejected");
    expect(sent).toEqual(["paws:pat"]);
  } finally {
    await close();
  }
});

test("another workspace's admin cannot answer a question on the work; its own admin can", async () => {
  const { db, close } = await tempStore();
  try {
    await twoWorkspaces(db);
    await addMember(db, { ...SAM, workspaceId: OLGA.workspaceId }, "member");
    const item = await pawsWork(db, "native-2");
    await applyWorkItemEvent(db, item.id, "blocking_question");
    const orchestrator = orchestratorFor(db);
    const question = await openQuestionPg(db, {
      itemId: item.id,
      sessionId: item.sessionId,
      body: "Should grey count as a colour?",
      options: ["Yes", "No"],
      now: NOW,
    });
    const answer = async (principal: Person, queue = false) =>
      (await handleQuestionAnswer(
        post(QUESTION_ANSWER_PATH, { questionId: question.id, answer: "Yes" }),
        {
          store: db,
          principal,
          sessionIds: [],
          submit: (input) => orchestrator.answerFromPaws(input),
          queue,
          now: () => NOW + 5,
        },
      ))!;

    expect((await answer(OLGA)).status).toBe(409);
    expect((await answer(OLGA, true)).status).toBe(409);
    expect((await answer(SAM, true)).status).toBe(200);
    const job = await queuedByOlga(db, QUESTION_ANSWER_JOB);
    expect(
      await runQueuedAnswer(
        db,
        job,
        (input) => orchestrator.answerFromPaws(input),
        () => NOW + 6,
      ),
    ).toBe("rejected");
    expect((await getQuestion(db, question.id))?.status).toBe("open");

    expect((await answer(SAM)).status).toBe(200);
    expect(await getQuestion(db, question.id)).toMatchObject({
      status: "answered",
      answeredBy: "linear-sam",
    });
  } finally {
    await close();
  }
});

test("another workspace's admin cannot approve a risk on the work; its own admin can", async () => {
  const { db, close } = await tempStore();
  try {
    await twoWorkspaces(db);
    const item = await pawsWork(db, "native-3");
    await applyWorkItemEvent(db, item.id, "blocking_question");
    const { question } = await openLinkAskPg(db, {
      asker: { itemId: item.id, runId: null, sessionId: item.sessionId },
      kind: "risk",
      head: "7f65200aa",
      link: "https://paws.example/dashboard/issues/native-3#risk",
      detail: "High-risk paths changed: src/auth/session.ts.",
      answerers: [],
      now: NOW,
    });
    const orchestrator = orchestratorFor(db);
    const decide = async (principal: Person) =>
      (await handleLinkAskAnswer(
        post(LINK_ASK_ANSWER_PATH, { questionId: question.id, decision: "approve" }),
        {
          store: db,
          principal,
          sessionIds: [],
          submit: (input) => orchestrator.decideLinkAsk(input),
          now: () => NOW + 5,
        },
      ))!;

    expect((await decide(OLGA)).status).toBe(409);
    expect((await getQuestion(db, question.id))?.status).toBe("open");
    expect((await decide(SAM)).status).toBe(200);
    expect((await getQuestion(db, question.id))?.status).toBe("answered");
  } finally {
    await close();
  }
});

test("another workspace's member cannot see the controls or stop the work; its own member can", async () => {
  const { db, close } = await tempStore();
  try {
    await twoWorkspaces(db);
    const item = await pawsWork(db, "native-4");
    const orchestrator = orchestratorFor(db);
    const controls = createExecutionControls({
      db,
      bus: orchestrator.bus,
      getPort: () => orchestrator,
      now: () => NOW + 5,
    });
    const actions = async (principal: Person) => {
      const response = (await controls.handle(
        new Request(`https://paws.example/api/execution-controls?itemId=${item.id}`),
        { ...principal, role: "admin" } as never,
        [],
      ))!;
      return ((await response.json()) as { actions?: string[] }).actions ?? [];
    };
    const stop = async (principal: Person) =>
      (await controls.handle(
        post("/api/execution-controls", {
          itemId: item.id,
          workItemId: item.id,
          version: item.version,
          action: "stop",
        }),
        { ...principal, role: "admin" } as never,
        [],
      ))!;

    expect(await actions(OLGA)).toEqual([]);
    expect((await stop(OLGA)).ok).toBe(false);
    expect((await getWorkItem(db, item.id))!.state).toBe("running");
    expect((await listJobs(db)).filter((row) => row.queue === EXECUTION_CONTROL_JOB)).toEqual([]);

    expect(await actions(PAT)).toContain("stop");
    expect((await stop(PAT)).status).toBe(200);
    expect((await getWorkItem(db, item.id))!.state).toBe("cancelled");
  } finally {
    await close();
  }
});

test("Retry rechecks membership and the exact failed version and arms only one resume", async () => {
  const { db, close } = await tempStore();
  try {
    await twoWorkspaces(db);
    const item = await pawsWork(db, "native-retry");
    const failed = await applyWorkItemEvent(db, item.id, "run_failed", { now: NOW });
    const orchestrator = orchestratorFor(db);
    const controls = createExecutionControls({
      db,
      bus: orchestrator.bus,
      getPort: () => orchestrator,
      now: () => NOW + 5,
      queue: true,
    });
    const retry = async (principal: Person, version = failed.version) =>
      (await controls.handle(
        post("/api/execution-controls", {
          itemId: item.id,
          workItemId: item.id,
          version,
          action: "restart_failed",
        }),
        { ...principal, role: "member" } as never,
        [],
      ))!;
    expect((await retry(OLGA)).status).toBe(403);
    expect((await retry(PAT, failed.version - 1)).status).toBe(409);
    expect((await retry(PAT)).status).toBe(202);
    expect((await retry(PAT)).status).toBe(202);
    const jobs = (await listJobs(db)).filter((job) => job.queue === EXECUTION_CONTROL_JOB);
    expect(jobs).toHaveLength(1);
    const queued = jobs[0]!.payload as Record<string, unknown>;
    expect(await controls.applyQueued({ ...queued, version: failed.version - 1 })).toBe("stale");
    await addMember(db, PAT, "member", false);
    expect(await controls.applyQueued(queued)).toBe("denied");
    expect((await getWorkItem(db, item.id))?.state).toBe("failed");
    await syncWorkspaceMember(db, {
      ...PAT,
      role: "member",
      active: true,
      teamIds: [],
      now: NOW + 1,
    });
    expect(await controls.applyQueued(queued)).toBe("applied");
    expect(await controls.applyQueued(queued)).toBe("stale");
    expect((await getWorkItem(db, item.id))?.state).toBe("queued");
    const resumes = (await listJobs(db)).filter((job) => job.queue === JOB_KIND.resume);
    expect(resumes).toHaveLength(1);
    expect(resumes[0]?.payload).toMatchObject({
      itemId: item.id,
      runId: item.currentRunId,
      reason: "follow_up",
    });
  } finally {
    await close();
  }
});

test("Needs your input leaves out work a person started while signed in to another workspace", async () => {
  const { db, close } = await tempStore();
  try {
    await twoWorkspaces(db);
    const samElsewhere: Person = { ...SAM, workspaceId: "other" };
    await addMember(db, samElsewhere, "member");
    const item = await pawsWork(db, "native-5");
    await applyWorkItemEvent(db, item.id, "blocking_question");
    await openQuestionPg(db, {
      itemId: item.id,
      sessionId: item.sessionId,
      body: "Should grey count as a colour?",
      options: ["Yes", "No"],
      now: NOW,
    });
    const listed = async (principal: Person) =>
      JSON.stringify(
        await (await handleNeedsInput(new Request(`https://paws.example${NEEDS_INPUT_PATH}`), {
          store: db,
          principal,
          sessionIds: [],
        }))!.json(),
      );
    expect(await listed(SAM)).toContain("native-5");
    expect(await listed(samElsewhere)).not.toContain("native-5");
  } finally {
    await close();
  }
});

test("older work with no start record is reached from its owner's workspace, or from none", async () => {
  const { db, close } = await tempStore();
  try {
    await twoWorkspaces(db);
    const owned = await pawsWork(db, "native-6", false);
    const unowned = await pawsWork(db, "native-7", false, null);
    expect((await messageAs(db, OLGA, owned.id, async () => "sent")).status).toBe(404);
    expect((await messageAs(db, PAT, owned.id, async () => "sent")).status).toBe(200);
    expect((await messageAs(db, OLGA, unowned.id, async () => "sent")).status).toBe(404);
    expect((await messageAs(db, PAT, unowned.id, async () => "sent")).status).toBe(404);
  } finally {
    await close();
  }
});

test("older work with no record of a workspace stays in reach when there is only one", async () => {
  const { db, close } = await tempStore();
  try {
    await addWorkspace(db, "ws");
    await addMember(db, PAT, "member");
    const item = await pawsWork(db, "native-8", false, null);
    expect((await messageAs(db, PAT, item.id, async () => "sent")).status).toBe(200);
  } finally {
    await close();
  }
});
