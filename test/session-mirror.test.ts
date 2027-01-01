import { fixtureRepositoryConfig } from "./fixture-agents";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { readAlerts } from "../src/alerts";
import { FakeClock } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  applyWorkItemEvent,
  beginImplementRun,
  enqueueOutboxOnce,
  getWorkItem,
  insertQueuedItem,
  publishSessionMetadataSteps,
  insertIssueVmSteps,
  sessionMirrorEventsSteps,
  sessionMirrorInboundSteps,
  syncWorkspaceMember,
  type Db,
  pgSchema,
} from "../src/db";
import { createExecutionControls } from "../src/execution-controls";
import { attachOrchestrator, reportIssueVmPhaseSteps } from "../src/loop";
import {
  createFakeIssueProvider,
  fakeIssueProviderDefinition,
  runSessionMirrorContract,
  type FakeIssueProvider,
  type IssueProviderContractCheck,
  type IssueProviderInstance,
  type IssueWebhookRequest,
  type SessionMirrorEvent,
  type SessionMirrorInboundEvent,
} from "../src/plugins";
import { getQuestion } from "../src/questions";
import {
  MAX_MIRROR_ACT_ATTEMPTS,
  MAX_MIRROR_DELIVERY_ATTEMPTS,
  sessionPageActs,
  type SessionMirrorActs,
} from "../src/session-mirror";
import { answerQuestionPg, askPg, cancelItemQuestionsPg, openQuestionPg } from "./questions";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { wireSources } from "./wire-sources";
import { sessionTimeline } from "./session-timeline";

const START = 1_700_000_000_000;
const ISSUE = { externalId: "iss-1", key: "FAKE-1" };

let store: { db: Db; close(): Promise<void> };
let db: Db;
let clock: number;
let provider: FakeIssueProvider;
let stops: { stop(): Promise<void> }[];
const now = () => clock;

beforeEach(async () => {
  store = await tempStore();
  db = store.db;
  clock = START;
  stops = [];
  provider = createFakeIssueProvider({ instance: "fake", now });
  provider.addIssue({ externalId: ISSUE.externalId, key: ISSUE.key, title: "Sort widgets" });
  provider.users.set("outside-pat", { id: "outside-pat", name: "Pat", email: "pat@example.com" });
  provider.users.set("outside-guest", {
    id: "outside-guest",
    name: "Guest",
    email: "guest@elsewhere.example",
  });
  await seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "ws", linearOrganizationId: "org", name: "Kyku", createdAt: START }),
    (q) =>
      q.orm
        .insert(q.t.workspaceUser)
        .values({ id: "user-2", linearUserId: "linear-2", name: "Pat", email: "pat@example.com" }),
  );
  await syncWorkspaceMember(db, {
    workspaceId: "ws",
    userId: "user-2",
    role: "member",
    active: true,
    teamIds: [],
    now: START,
  });
});

afterEach(async () => {
  for (const entry of stops) await entry.stop();
  await store.close();
});

function mirroring(entry: FakeIssueProvider): IssueProviderInstance {
  return {
    instance: entry.instance,
    definition: fakeIssueProviderDefinition,
    provider: entry,
    sessionMirror: entry.sessionMirror,
  };
}

async function paws(options: { works?: boolean; acts?: SessionMirrorActs } = {}) {
  const followUps: { itemId: string; body: string }[] = [];
  const fake = new FakeClock(START + 1_000);
  const orchestrator = attachOrchestrator({
    readRepositoryConfig: fixtureRepositoryConfig,
    store: db,
    jobs: new JobLoop(db, fake),
    outbox: new OutboxDispatcher(db, fake),
    pawsRoot: "/tmp/paws-session-mirror",
    clock: fake,
    remoteFollowUp: (itemId, body) => {
      followUps.push({ itemId, body });
      return true;
    },
  });
  const controls = createExecutionControls({
    db,
    bus: orchestrator.bus,
    getPort: () => orchestrator,
    now,
  });
  const { intake, sessionMirror: mirror } = await wireSources(db, {
    issueProviders: [mirroring(provider)],
    now,
    acts:
      options.acts ??
      sessionPageActs({
        db,
        send: () => (input) => orchestrator.sendFromPaws(input),
        submit: () => (input) => orchestrator.answerFromPaws(input),
        stop: () => controls.stopAs,
        now,
      }),
    runsJobs: options.works ?? true,
  });
  stops.push(mirror, intake);
  return { mirror, intake, followUps };
}

async function sourcedItem(id: string, issue = ISSUE) {
  await insertQueuedItem(db, { id, title: "Sort widgets" });
  await seed(db, (q) =>
    q.orm
      .update(q.t.workItem)
      .set({
        linearIssueId: null,
        linearIdentifier: null,
        sessionKey: null,
        issueProvider: fakeIssueProviderDefinition.name,
        issueExternalId: issue.externalId,
        issueKey: issue.key,
      })
      .where(eq(q.t.workItem.id, id)),
  );
  await beginImplementRun(db, id, clock);
  return (await getWorkItem(db, id))!;
}

const says = (itemId: string, kind: "thought" | "action" | "response" | "error", body: string) =>
  enqueueOutboxOnce(db, {
    target: "linear",
    op: "activity",
    orderingKey: itemId,
    idempotencyKey: `${kind}:${itemId}:${body}`,
    payload: { kind, body, itemId },
    now: clock,
  });

const publishes = (itemId: string, field: "plan" | "summary", value: unknown) =>
  db.transaction((q) =>
    publishSessionMetadataSteps(q, {
      sessionId: itemId,
      generation: 0,
      op: `linear.session.${field}`,
      field,
      value,
      payload: { [field]: value },
      final: false,
      idempotencyKey: `${field}:${itemId}:${JSON.stringify(value)}`,
      intervalMs: 0,
      at: clock,
    }),
  );

const stored = (sessionId: string) => db.run((q) => sessionMirrorEventsSteps(q, sessionId));
const inbound = (eventId: string) => db.run((q) => sessionMirrorInboundSteps(q, `fake:${eventId}`));
const shown = (sessionId: string): SessionMirrorEvent[] =>
  provider.sessionMirror.shown.get(provider.sessionMirror.sessions.get(sessionId) ?? "") ?? [];

function expectAllOk(checks: readonly IssueProviderContractCheck[]) {
  expect(
    checks.filter((check) => !check.ok).map((check) => `${check.name}: ${check.detail}`),
  ).toEqual([]);
  expect(checks.length).toBeGreaterThan(0);
}

function tamper(request: IssueWebhookRequest): IssueWebhookRequest {
  const body = new TextDecoder().decode(request.body).replace("}", ',"tampered":true}');
  return { ...request, body: new TextEncoder().encode(body) };
}

describe("the session mirror contract", () => {
  test("the synthetic provider's mirror passes", async () => {
    const delivery = (sessionId: string) =>
      provider.deliver([], {
        deliveryId: `delivery-${sessionId}`,
        sessionEvents: [
          {
            instance: "fake",
            eventId: `said-${sessionId}`,
            sessionId,
            kind: "message",
            body: "Use the blue palette.",
            actor: { id: "outside-pat" },
            occurredAtMs: START,
          },
        ],
      }).raw;
    expectAllOk(
      await runSessionMirrorContract({
        mirror: provider.sessionMirror,
        provider,
        instance: "fake",
        issue: ISSUE,
        signedSessionWebhook: delivery,
        tamperedSessionWebhook: (sessionId) => tamper(delivery(sessionId)),
        shownEventIds: async (sessionId) => shown(sessionId).map((event) => event.eventId),
      }),
    );
  });

  test("the fake source plugin mirrors a whole session and sends a message, an answer and a stop back", async () => {
    const { mirror, intake, followUps } = await paws();
    await mirror.sync();
    const item = await sourcedItem("sourced-1");
    const send = async (events: SessionMirrorInboundEvent[]) => {
      const response = await intake.handleWebhook(
        "fake",
        provider.deliver([], { sessionEvents: events }).request,
      );
      expect(response.status).toBe(200);
      await mirror.apply();
    };

    await says(item.id, "thought", "Reading the issue.");
    await publishes(item.id, "plan", [
      { content: "Implement", status: "inProgress" },
      { content: "Verify", status: "pending" },
    ]);
    await says(item.id, "action", "Ran the tests.");
    await mirror.deliver();
    expect(shown(item.sessionId).map((event) => event.kind)).toEqual([
      "session_started",
      "thought",
      "plan",
      "action",
    ]);

    const said = provider.recordSessionEvent({
      sessionId: item.sessionId,
      actorId: "outside-pat",
      kind: "message",
      body: "Use the blue palette.",
    });
    await send([said]);
    expect(followUps).toEqual([{ itemId: item.id, body: "Use the blue palette." }]);
    expect((await inbound(said.eventId))?.outcome).toBe("applied");
    expect((await sessionTimeline(db, item.id)).activities.map((entry) => entry.body)).toContain(
      "Pat sent a message: Use the blue palette.",
    );

    await applyWorkItemEvent(db, item.id, "blocking_question");
    const { question } = await askPg(
      db,
      { itemId: item.id, runId: null, sessionId: item.sessionId },
      "agent",
      "Should grey count as a colour?",
      { options: ["Yes", "No"], now: clock },
    );
    await mirror.deliver();
    const opened = shown(item.sessionId).find((event) => event.kind === "question_opened");
    expect(opened).toMatchObject({
      questionId: question.id,
      body: "Should grey count as a colour?",
      options: [
        { value: "Yes", label: "Yes" },
        { value: "No", label: "No" },
      ],
      answerable: true,
    });
    const answered = provider.recordSessionEvent({
      sessionId: item.sessionId,
      actorId: "outside-pat",
      kind: "answer",
      questionId: question.id,
      body: "Yes",
    });
    await send([answered]);
    expect(await getQuestion(db, question.id)).toMatchObject({
      status: "answered",
      answer: "Yes",
      answeredBy: "linear-2",
    });

    await says(item.id, "error", "The first push was refused.");
    await says(item.id, "response", "The change is ready.");
    await publishes(item.id, "summary", "Made the widget blue.");

    const stop = provider.recordSessionEvent({
      sessionId: item.sessionId,
      actorId: "outside-pat",
      kind: "stop",
    });
    await send([stop]);
    expect((await getWorkItem(db, item.id))!.state).toBe("cancelled");
    expect((await sessionTimeline(db, item.id)).activities.map((entry) => entry.body)).toContain(
      "Pat stopped the work.",
    );

    await mirror.deliver();
    const events = shown(item.sessionId);
    const kinds = events.map((event) => event.kind);
    expect(pgSchema.SESSION_MIRROR_EVENT_KINDS).toHaveLength(11);
    for (const kind of pgSchema.SESSION_MIRROR_EVENT_KINDS) expect(kinds).toContain(kind);
    expect(kinds[0]).toBe("session_started");
    expect(kinds.at(-1)).toBe("session_ended");
    expect(events.at(-1)).toMatchObject({ kind: "session_ended", outcome: "cancelled" });
    expect(kinds.indexOf("question_opened")).toBeLessThan(kinds.indexOf("question_answered"));
    for (const event of events)
      expect(event).toMatchObject({ sessionId: item.sessionId, itemId: item.id, issue: ISSUE });
    expect(new Set(events.map((event) => event.eventId)).size).toBe(events.length);
    expect(events.map((event) => event.sequence)).toEqual(
      events.map((event) => event.sequence).toSorted((a, b) => a - b),
    );
    expect([...provider.sessionMirror.sessions]).toEqual([[item.sessionId, "outside-session-1"]]);
    expect((await stored(item.sessionId)).map((record) => record.outcome)).toEqual(
      events.map(() => "delivered"),
    );
  });

  test("how much the mirror shows is the plugin's own setting", async () => {
    const { mirror } = await paws();
    await mirror.sync();
    provider.sessionMirror.detail = "milestones";
    const item = await sourcedItem("sourced-quiet");
    await says(item.id, "thought", "Reading the issue.");
    await says(item.id, "response", "The change is ready.");
    await mirror.deliver();
    expect(shown(item.sessionId).map((event) => event.kind)).toEqual([
      "session_started",
      "response",
    ]);
    expect(provider.sessionMirror.deliveries.map((event) => event.kind)).toEqual([
      "session_started",
      "thought",
      "response",
    ]);
  });
});

describe("question delivery", () => {
  const alerts = async () =>
    (await readAlerts(db, clock)).filter((alert) => alert.id === "question_not_delivered");
  const calls = () =>
    provider.sessionMirror.deliveries.filter((event) => event.kind === "question_opened");

  async function failQuestion() {
    const { mirror } = await paws();
    await mirror.sync();
    const item = await sourcedItem("pending-question");
    await applyWorkItemEvent(db, item.id, "blocking_question");
    await mirror.deliver();
    const { question } = await askPg(
      db,
      { itemId: item.id, runId: null, sessionId: item.sessionId },
      "agent",
      "Which colour?",
      { now: clock },
    );
    for (let attempt = 0; attempt < MAX_MIRROR_DELIVERY_ATTEMPTS; attempt++) {
      clock += 600_000;
      provider.sessionMirror.failures.push(new Error("Tracker offline"));
      await mirror.deliver();
    }
    expect(calls()).toHaveLength(MAX_MIRROR_DELIVERY_ATTEMPTS);
    return { mirror, item, question };
  }

  test("an exhausted question stays visible until one successful ten-minute retry", async () => {
    const { mirror, item } = await failQuestion();
    expect(await alerts()).toMatchObject([
      { severity: "warning", detail: expect.stringContaining("Tracker offline") },
    ]);
    expect((await sessionTimeline(db, item.id)).questions[0]).toMatchObject({
      undeliveredTo: fakeIssueProviderDefinition.name,
    });
    await says(item.id, "thought", "Still here");
    clock += 599_999;
    await mirror.deliver();
    expect(shown(item.sessionId).at(-1)).toMatchObject({ kind: "thought", body: "Still here" });
    expect(calls()).toHaveLength(10);
    clock++;
    provider.sessionMirror.failures.push(new Error("Still offline"));
    await mirror.deliver();
    expect(calls()).toHaveLength(11);
    const last = (await alerts())[0]!;
    expect(last.detail).toContain("Still offline");
    expect(last.count).toBe(1);
    clock += 600_000;
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const send = provider.sessionMirror.deliver;
    provider.sessionMirror.deliver = async (event, options) => {
      started.resolve();
      await finish.promise;
      await send(event, options);
    };
    const retry = mirror.deliver();
    await started.promise;
    try {
      expect(await alerts()).toMatchObject([{ count: 1, detail: last.detail }]);
    } finally {
      finish.resolve();
      await retry;
    }
    clock += 600_000;
    await mirror.deliver();
    expect(new Set(calls().map((event) => event.eventId)).size).toBe(1);
    expect(shown(item.sessionId).filter((event) => event.kind === "question_opened")).toHaveLength(
      1,
    );
    expect(await alerts()).toEqual([]);
    expect((await sessionTimeline(db, item.id)).questions[0]).not.toHaveProperty("undeliveredTo");
  });

  test.each(["answer", "cancel"])("%s in Paws prevents another attempt", async (action) => {
    const { mirror, item, question } = await failQuestion();
    if (action === "answer")
      await answerQuestionPg(db, question.id, {
        answer: "blue",
        answeredBy: "paws:user-2",
        now: clock,
      });
    else await cancelItemQuestionsPg(db, item.id, clock);
    clock += 600_000;
    await mirror.deliver();
    expect(calls()).toHaveLength(10);
    expect(await alerts()).toEqual([]);
    expect((await sessionTimeline(db, item.id)).questions[0]).not.toHaveProperty("undeliveredTo");
  });

  test("later events pass a question between attempts and a slow recovery raises no alert", async () => {
    const { mirror } = await paws();
    await mirror.sync();
    const item = await sourcedItem("temporary");
    await mirror.deliver();
    await askPg(
      db,
      { itemId: item.id, sessionId: item.sessionId, runId: null },
      "agent",
      "Which?",
      { now: clock },
    );
    provider.sessionMirror.failures.push(new Error("Retry"));
    await says(item.id, "thought", "Continuing");
    await mirror.deliver();
    expect(shown(item.sessionId).at(-1)).toMatchObject({ kind: "thought", body: "Continuing" });
    expect(await alerts()).toEqual([]);
    clock += 5_000;
    await mirror.deliver();
    expect(shown(item.sessionId).at(-1)?.kind).toBe("question_opened");
    expect(await alerts()).toEqual([]);
  });
});

describe("a failing mirror", () => {
  test("a mirror that fails every call does not delay or fail the work item", async () => {
    const { mirror, intake } = await paws();
    await mirror.sync();
    provider.sessionMirror.failing = true;
    const item = await sourcedItem("sourced-2");
    await says(item.id, "thought", "Reading the issue.");
    await mirror.deliver();
    await applyWorkItemEvent(db, item.id, "blocking_question");
    const { question } = await askPg(
      db,
      { itemId: item.id, runId: null, sessionId: item.sessionId },
      "agent",
      "Should grey count as a colour?",
      { options: ["Yes", "No"], now: clock },
    );
    await mirror.deliver();

    const answer = provider.recordSessionEvent({
      sessionId: item.sessionId,
      actorId: "outside-pat",
      kind: "answer",
      questionId: question.id,
      body: "No",
    });
    const stop = provider.recordSessionEvent({
      sessionId: item.sessionId,
      actorId: "outside-pat",
      kind: "stop",
    });
    await intake.handleWebhook(
      "fake",
      provider.deliver([], { sessionEvents: [answer, stop] }).request,
    );
    await mirror.apply();
    expect((await getQuestion(db, question.id))?.status).toBe("answered");
    expect((await getWorkItem(db, item.id))!.state).toBe("cancelled");

    expect(shown(item.sessionId)).toEqual([]);
    expect((await sessionTimeline(db, item.id)).activities.map((entry) => entry.body)).toContain(
      "Reading the issue.",
    );
    const waiting = await stored(item.sessionId);
    expect(waiting.map((record) => record.kind)).toContain("session_ended");
    expect(waiting.every((record) => record.outcome === null)).toBe(true);
    expect(waiting[0]).toMatchObject({ kind: "session_started", attempts: 1 });
    expect(waiting[0]?.lastError).toContain("failing");

    // Why: Each event is tried a bounded number of times and then passed over, so the queue empties.
    for (let round = 0; round < waiting.length * MAX_MIRROR_DELIVERY_ATTEMPTS; round++) {
      clock += 60 * 60_000;
      await mirror.deliver();
    }
    const given = await stored(item.sessionId);
    expect(given.find((record) => record.kind === "question_opened")?.outcome).toBe("skipped");
    expect(given.map((record) => record.outcome)).toEqual(
      given.map((record) => (record.kind === "question_opened" ? "skipped" : "failed")),
    );
    expect(given.map((record) => record.attempts)).toEqual(
      given.map((record) => (record.kind === "question_opened" ? 0 : MAX_MIRROR_DELIVERY_ATTEMPTS)),
    );
    expect((await getWorkItem(db, item.id))!.state).toBe("cancelled");
  });

  test("the work does not wait while a call to the mirror hangs", async () => {
    const { mirror } = await paws();
    await mirror.sync();
    let release = () => {};
    let entered = () => {};
    const calling = new Promise<void>((resolve) => (entered = resolve));
    const real = provider.sessionMirror.deliver.bind(provider.sessionMirror);
    let hung = false;
    provider.sessionMirror.deliver = async (event, options) => {
      if (!hung) {
        hung = true;
        entered();
        await new Promise<void>((resolve) => (release = resolve));
      }
      await real(event, options);
    };
    const item = await sourcedItem("sourced-3");
    const delivering = mirror.deliver();
    await calling;
    await says(item.id, "thought", "Reading the issue.");
    await applyWorkItemEvent(db, item.id, "blocking_question");
    expect((await getWorkItem(db, item.id))!.state).toBe("awaiting_input");
    expect(shown(item.sessionId)).toEqual([]);
    release();
    await delivering;
    await mirror.deliver();
    expect(shown(item.sessionId).map((event) => event.kind)).toEqual([
      "session_started",
      "thought",
      "waiting_on_person",
    ]);
  });

  test("a failed delivery is retried later, in order, and shows once", async () => {
    const { mirror } = await paws();
    await mirror.sync();
    const item = await sourcedItem("sourced-4");
    await says(item.id, "thought", "Reading the issue.");
    provider.sessionMirror.failures.push(new Error("outside system is down"));
    await mirror.deliver();
    expect(shown(item.sessionId)).toEqual([]);
    expect((await stored(item.sessionId))[0]).toMatchObject({
      attempts: 1,
      outcome: null,
      lastError: "outside system is down",
    });
    await mirror.deliver();
    expect(provider.sessionMirror.deliveries).toHaveLength(1);
    clock += 60_000;
    await mirror.deliver();
    expect(shown(item.sessionId).map((event) => event.kind)).toEqual([
      "session_started",
      "thought",
    ]);
    expect(provider.sessionMirror.deliveries.map((event) => event.kind)).toEqual([
      "session_started",
      "session_started",
      "thought",
    ]);
  });

  test("with no mirror installed the work runs and nothing is stored for a mirror", async () => {
    const item = await sourcedItem("sourced-5");
    await says(item.id, "thought", "Reading the issue.");
    await applyWorkItemEvent(db, item.id, "blocking_question");
    expect((await getWorkItem(db, item.id))!.state).toBe("awaiting_input");
    expect(await stored(item.sessionId)).toEqual([]);
  });

  test("an event stored for a plugin that is no longer installed is passed over", async () => {
    const { mirror } = await paws();
    await mirror.sync();
    const item = await sourcedItem("sourced-6");
    const { sessionMirror: later } = await wireSources(db, {
      issueProviders: [
        {
          instance: "other",
          definition: { ...fakeIssueProviderDefinition, name: "other-issues" },
          provider,
          sessionMirror: provider.sessionMirror,
        },
      ],
      now,
    });
    stops.push(later);
    await later.deliver();
    expect((await stored(item.sessionId)).map((record) => record.outcome)).toEqual([null]);
    expect(provider.sessionMirror.deliveries).toEqual([]);
  });
});

describe("only work from a mirroring source is mirrored", () => {
  test("work with no source and work from Linear store no session events", async () => {
    const { mirror } = await paws();
    await mirror.sync();
    await insertQueuedItem(db, { id: "linear-1", sessionKey: "ses_1", title: "Policy" });
    await beginImplementRun(db, "linear-1", clock);
    await insertQueuedItem(db, { id: "native-1", title: "Sort widgets" });
    await seed(db, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ linearIssueId: null, linearIdentifier: null, sessionKey: null })
        .where(eq(q.t.workItem.id, "native-1")),
    );
    await beginImplementRun(db, "native-1", clock);
    await says("native-1", "thought", "Reading the issue.");
    for (const id of ["linear-1", "native-1"])
      expect(await stored((await getWorkItem(db, id))!.sessionId)).toEqual([]);
    await mirror.deliver();
    expect(provider.sessionMirror.deliveries).toEqual([]);
  });
});

describe("what a mirror sends back", () => {
  test("a redelivered event is applied once", async () => {
    const { mirror, intake, followUps } = await paws();
    await mirror.sync();
    const item = await sourcedItem("sourced-7");
    const said = provider.recordSessionEvent({
      sessionId: item.sessionId,
      actorId: "outside-pat",
      kind: "message",
      body: "Use the blue palette.",
    });
    for (const deliveryId of ["d-1", "d-2"]) {
      const response = await intake.handleWebhook(
        "fake",
        provider.deliver([], { deliveryId, sessionEvents: [said] }).request,
      );
      expect(response.status).toBe(200);
      await mirror.apply();
    }
    await intake.pollOnce("fake");
    await mirror.apply();
    expect(followUps).toEqual([{ itemId: item.id, body: "Use the blue palette." }]);
  });

  test("the catch-up poll brings in an event a lost delivery carried", async () => {
    const { mirror, intake, followUps } = await paws();
    await mirror.sync();
    const item = await sourcedItem("sourced-8");
    provider.recordSessionEvent({
      sessionId: item.sessionId,
      actorId: "outside-pat",
      kind: "message",
      body: "Any news?",
    });
    await intake.pollOnce("fake");
    await mirror.apply();
    expect(followUps).toEqual([{ itemId: item.id, body: "Any news?" }]);
    await mirror.deliver();
    expect(replies(item.sessionId)).toEqual([]);
  });

  test("a tampered delivery is refused and nothing is stored", async () => {
    const { mirror, intake, followUps } = await paws();
    await mirror.sync();
    const item = await sourcedItem("sourced-9");
    const said = provider.recordSessionEvent({
      sessionId: item.sessionId,
      actorId: "outside-pat",
      kind: "message",
      body: "Use the blue palette.",
    });
    const signed = provider.deliver([], { sessionEvents: [said] }).request;
    const body = (await signed.text()).replace("blue", "red");
    const response = await intake.handleWebhook(
      "fake",
      new Request(signed.url, { method: "POST", headers: signed.headers, body }),
    );
    expect(response.status).toBe(401);
    await mirror.apply();
    expect(await inbound(said.eventId)).toBeNull();
    expect(followUps).toEqual([]);
  });

  const replies = (sessionId: string) =>
    shown(sessionId).filter((event) => event.eventId.startsWith("act:"));

  test.each(["answer_completed", "cancel"] as const)(
    "a message after %s gets the reason, and an impossible stop gets its own reply",
    async (event) => {
      const { mirror, followUps } = await paws();
      await mirror.sync();
      const item = await sourcedItem("done");
      await applyWorkItemEvent(db, item.id, event);
      const actor = { sessionId: item.sessionId, actorId: "outside-pat" };
      const message = provider.recordSessionEvent({
        ...actor,
        kind: "message",
        body: "One more change",
      });
      const stop = provider.recordSessionEvent({ ...actor, kind: "stop" });
      await mirror.receive("fake", [message, stop]);
      await mirror.apply();
      await mirror.deliver();
      expect(followUps).toEqual([]);
      expect(replies(item.sessionId)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "response",
            interim: true,
            eventId: `act:fake:${message.eventId}`,
            body: expect.stringContaining(event === "cancel" ? "stopped" : "finished"),
          }),
          expect.objectContaining({
            kind: "response",
            interim: true,
            eventId: `act:fake:${stop.eventId}`,
            body: expect.stringContaining("stop"),
          }),
        ]),
      );
      expect(replies(item.sessionId)).toHaveLength(2);
    },
  );

  test("three messages by a nonmember get one reply without exposing the work", async () => {
    const { mirror, followUps } = await paws();
    await mirror.sync();
    const item = await sourcedItem("members");
    const messages = ["Hi", "Stop", "x".repeat(10_001)].map((body) =>
      provider.recordSessionEvent({
        sessionId: item.sessionId,
        actorId: "outside-guest",
        kind: "message",
        body,
      }),
    );
    await mirror.receive("fake", messages);
    await mirror.apply();
    await mirror.deliver();
    expect(replies(item.sessionId)).toMatchObject([
      {
        eventId: `act:not-member:${item.id}:outside-guest`,
        kind: "response",
        interim: true,
        body: expect.stringContaining("Only workspace members"),
      },
    ]);
    expect(followUps).toEqual([]);
  });

  test("a second answer gets one reply and leaves the first answer intact", async () => {
    const { mirror } = await paws();
    await mirror.sync();
    const item = await sourcedItem("closed");
    await applyWorkItemEvent(db, item.id, "blocking_question");
    const asker = { itemId: item.id, sessionId: item.sessionId, runId: null };
    const { question } = await askPg(db, asker, "agent", "Which?", { now: clock });
    for (const body of ["red", "blue"]) {
      const event = provider.recordSessionEvent({
        sessionId: item.sessionId,
        actorId: "outside-pat",
        kind: "answer",
        questionId: question.id,
        body,
      });
      await mirror.receive("fake", [event]);
      await mirror.apply();
    }
    await mirror.deliver();
    expect((await getQuestion(db, question.id))?.answer).toBe("red");
    expect(replies(item.sessionId)).toMatchObject([
      { interim: true, body: expect.stringContaining("already answered") },
    ]);
  });

  test("oversized messages get a limit and an open decision directs the person to Paws", async () => {
    const { mirror, followUps } = await paws();
    await mirror.sync();
    const item = await sourcedItem("decision");
    await applyWorkItemEvent(db, item.id, "blocking_question");
    const asker = { itemId: item.id, sessionId: item.sessionId, runId: null };
    await askPg(db, asker, "link", "Approve?", { now: clock });
    const actor = { sessionId: item.sessionId, actorId: "outside-pat" };
    const events = [
      provider.recordSessionEvent({ ...actor, kind: "message", body: "x".repeat(10_001) }),
      provider.recordSessionEvent({ ...actor, kind: "message", body: "Keep the green badge." }),
    ];
    await mirror.receive("fake", events);
    await mirror.apply();
    await mirror.deliver();
    expect(replies(item.sessionId)).toMatchObject([
      { interim: true, body: expect.stringContaining("10,000") },
      { interim: true, body: expect.stringContaining("in Paws") },
    ]);
    expect(followUps).toEqual([]);
  });

  test("an act is refused for a stranger, a non-member, another source's session and oversized text", async () => {
    const { mirror, intake, followUps } = await paws();
    await mirror.sync();
    const item = await sourcedItem("sourced-10");
    await insertQueuedItem(db, { id: "linear-2", sessionKey: "ses_2", title: "Policy" });
    await beginImplementRun(db, "linear-2", clock);
    const other = (await getWorkItem(db, "linear-2"))!;
    const act = (sessionId: string, actorId: string, kind: "message" | "stop" = "message") =>
      provider.recordSessionEvent(
        kind === "stop"
          ? { sessionId, actorId, kind }
          : { sessionId, actorId, kind, body: "Use the blue palette." },
      );
    const stranger = act(item.sessionId, "outside-nobody", "stop");
    const guest = act(item.sessionId, "outside-guest", "stop");
    const foreign = act(other.sessionId, "outside-pat", "stop");
    const unknown = act("no-such-session", "outside-pat");
    const long = provider.recordSessionEvent({
      sessionId: item.sessionId,
      actorId: "outside-pat",
      kind: "message",
      body: "x".repeat(10_001),
    });
    await intake.handleWebhook(
      "fake",
      provider.deliver([], { sessionEvents: [stranger, guest, foreign, unknown, long] }).request,
    );
    await mirror.apply();
    for (const event of [stranger, guest, foreign, unknown, long])
      expect((await inbound(event.eventId))?.outcome).toBe("refused");
    expect((await inbound(stranger.eventId))?.lastError).toBe("not_member");
    expect((await inbound(guest.eventId))?.lastError).toBe("not_member");
    expect((await inbound(foreign.eventId))?.lastError).toBe("wrong_session");
    expect((await getWorkItem(db, item.id))!.state).toBe("running");
    expect((await getWorkItem(db, other.id))!.state).toBe("running");

    await applyWorkItemEvent(db, item.id, "blocking_question");
    const idle = act(item.sessionId, "outside-pat");
    const question = await openQuestionPg(db, {
      itemId: other.id,
      sessionId: other.sessionId,
      body: "Which way?",
      options: ["Left", "Right"],
      now: clock,
    });
    const crossed = provider.recordSessionEvent({
      sessionId: item.sessionId,
      actorId: "outside-pat",
      kind: "answer",
      questionId: question.id,
      body: "Left",
    });
    await intake.handleWebhook(
      "fake",
      provider.deliver([], { sessionEvents: [idle, crossed] }).request,
    );
    await mirror.apply();
    expect((await inbound(idle.eventId))?.outcome).toBe("applied");
    expect((await inbound(crossed.eventId))?.lastError).toBe("question_missing");
    expect((await getQuestion(db, question.id))?.status).not.toBe("answered");
    expect(followUps).toEqual([]);
  });

  test("an event from an instance that mirrors nothing, or a malformed one, is dropped", async () => {
    const { mirror } = await paws();
    await mirror.sync();
    const event: SessionMirrorInboundEvent = {
      instance: "fake",
      eventId: "evt-a",
      sessionId: "session-a",
      kind: "message",
      body: "Hello",
      actor: { id: "outside-pat" },
      occurredAtMs: START,
    };
    expect(await mirror.receive("elsewhere", [{ ...event, instance: "elsewhere" }])).toBe(0);
    expect(
      await mirror.receive("fake", [
        { ...event, eventId: "evt-b", instance: "elsewhere" },
        { ...event, eventId: "evt-c", body: "   " },
        { ...event, eventId: "" },
      ]),
    ).toBe(0);
    expect(await mirror.receive("fake", [event])).toBe(1);
    expect(await mirror.receive("fake", [event])).toBe(0);
  });

  test("a web process stores the event and a worker applies it", async () => {
    const web = await paws({ works: false });
    await web.mirror.sync();
    const item = await sourcedItem("sourced-11");
    const said = provider.recordSessionEvent({
      sessionId: item.sessionId,
      actorId: "outside-pat",
      kind: "message",
      body: "Use the blue palette.",
    });
    await web.intake.handleWebhook("fake", provider.deliver([], { sessionEvents: [said] }).request);
    expect(await inbound(said.eventId)).toMatchObject({ outcome: null, attempts: 0 });
    const worker = await paws();
    await worker.mirror.apply();
    expect((await inbound(said.eventId))?.outcome).toBe("applied");
    expect(worker.followUps).toEqual([{ itemId: item.id, body: "Use the blue palette." }]);
    expect(web.followUps).toEqual([]);
  });

  test("a worker leaves an event for an instance it doesn't know yet", async () => {
    const web = await paws({ works: false });
    await web.mirror.sync();
    const item = await sourcedItem("sourced-20");
    const said = provider.recordSessionEvent({
      sessionId: item.sessionId,
      actorId: "outside-pat",
      kind: "message",
      body: "Use the blue palette.",
    });
    await web.mirror.receive("fake", [said]);
    const other = createFakeIssueProvider({ instance: "other", now });
    const { sessionMirror: worker } = await wireSources(db, {
      issueProviders: [mirroring(other)],
      now,
    });
    stops.push(worker);
    await worker.apply();
    expect((await inbound(said.eventId))?.outcome).toBeNull();
  });

  test("an act that keeps failing is retried a bounded number of times and never applied twice", async () => {
    let calls = 0;
    const refusing: SessionMirrorActs = {
      message: async () => {
        calls++;
        throw new Error("Paws isn't ready");
      },
      answer: async () => ({ outcome: "applied" }),
      stop: async () => ({ outcome: "applied" }),
    };
    const { mirror } = await paws({ acts: refusing });
    await mirror.sync();
    const item = await sourcedItem("sourced-12");
    const said = provider.recordSessionEvent({
      sessionId: item.sessionId,
      actorId: "outside-pat",
      kind: "message",
      body: "Use the blue palette.",
    });
    await mirror.receive("fake", [said]);
    await mirror.apply();
    expect(await inbound(said.eventId)).toMatchObject({ outcome: null, attempts: 1 });
    for (let round = 0; round < MAX_MIRROR_ACT_ATTEMPTS; round++) {
      clock += 60 * 60_000;
      await mirror.apply();
    }
    expect(await inbound(said.eventId)).toMatchObject({
      outcome: "failed",
      attempts: MAX_MIRROR_ACT_ATTEMPTS,
    });
    expect(calls).toBe(MAX_MIRROR_ACT_ATTEMPTS);
    await mirror.deliver();
    expect(replies(item.sessionId)).toMatchObject([
      { kind: "response", interim: true, body: expect.stringContaining("send it again") },
    ]);
    expect(JSON.stringify(replies(item.sessionId))).not.toContain("isn't ready");
  });
});

describe("core names no Linear session in the mirror", () => {
  const root = join(import.meta.dir, "..", "src");
  const files = [
    ...readdirSync(join(root, "session-mirror")).map((name) => join("session-mirror", name)),
    join("db", "session-mirror.ts"),
    join("db", "schema-pg", "session-mirror.ts"),
    join("plugins", "session-mirror-contract.ts"),
  ];

  test("the mirror's code never mentions Linear and imports nothing from it", () => {
    expect(files.length).toBeGreaterThan(4);
    for (const file of files) {
      const source = readFileSync(join(root, file), "utf8");
      expect({ file, linear: /linear/i.test(source) }).toEqual({ file, linear: false });
    }
  });

  test("the mirror part of the plugin interface carries only the Paws session id", () => {
    const api = readFileSync(join(root, "plugins", "api.ts"), "utf8");
    const start = api.indexOf("export type SessionMirrorPlanStep");
    const end = api.indexOf("export interface SessionMirror ");
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const mirror = api.slice(start, api.indexOf("}", end) + 1);
    expect(/linear/i.test(mirror)).toBe(false);
    expect(mirror).toContain("sessionId");
  });
});

test("the states of an issue VM reach the mirror of work with no Linear session", async () => {
  const { mirror } = await paws({ works: false });
  await mirror.start();
  const item = await sourcedItem("vm-item");
  await db.transaction((q) =>
    insertIssueVmSteps(q, {
      workspaceId: "ws",
      memberUserId: "user-2",
      itemId: item.id,
      provider: "boat",
      now: clock,
    }),
  );
  for (let i = 0; i < 2; i++)
    await db.transaction((q) => reportIssueVmPhaseSteps(q, item.id, clock));
  expect(
    (await stored(item.sessionId)).flatMap((event) =>
      event.kind === "thought" ? [event.payload["body"]] : [],
    ),
  ).toEqual(["Requested an issue VM on boat."]);
});
