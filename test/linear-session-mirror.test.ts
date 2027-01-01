import { fixtureRepositoryConfig } from "./fixture-agents";
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { FakeClock, LINEAR_PROVIDER } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  applyWorkItemEvent,
  beginImplementRun,
  enqueueOutboxOnce,
  getWorkItem,
  insertQueuedItem,
  itemTrackerSessionSteps,
  recordItemPullRequest,
  recordSessionActivitySteps,
  syncWorkspaceMember,
  type Db,
} from "../src/db";
import { createExecutionControls } from "../src/execution-controls";
import {
  createFakeTracker,
  createLinearIssueProvider,
  createLinearSessionMirror,
  createMemoryLinearMirrorState,
  linearMirrorSettings,
  linearSourceDefinition,
  type AcceptedLinearEvent,
  type IntakeSighting,
  type LinearMirrorSettings,
  type LinearSessionMirror,
  type LinearSessionMirrorOptions,
} from "../packages/plugin-linear/src/linear";
import type { ProgressUpdate } from "../src/core";
import type { PullCi } from "../packages/plugin-github/src/github";
import { activityDetail, attachOrchestrator } from "../src/loop";
import { finishOpenedSessions } from "../src/loop/session-done";
import {
  runSessionMirrorContract,
  type IssueProviderContractCheck,
  type IssueProviderInstance,
  type IssueWebhookRequest,
  type SessionMirrorEvent,
} from "../src/plugins";
import { getQuestion } from "../src/questions";
import { sessionPageActs } from "../src/session-mirror";
import { askPg } from "./questions";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { saveOwnTrackerValues, saveTrackerValues, withTrackers } from "./tracker-settings";
import { wireSources } from "./wire-sources";
import { activityFacts } from "./message-keys";

const NOW = Date.parse("2026-12-21T12:00:00.000Z");
const SECRET = "fake-linear-webhook-secret";
const ISSUE = { externalId: "issue-1", key: "PAS-1" };
const LINEAR = { definition: linearSourceDefinition };

function reconcilingTracker() {
  const tracker = createFakeTracker();
  const posted = new Map<string, string>();
  const sessions: LinearSessionMirrorOptions["sessions"] = {
    async createActivity(update, options, session) {
      if (options?.reconcile && update.id !== undefined && posted.has(update.id)) {
        if (posted.get(update.id) !== update.body)
          throw new Error("The existing Linear activity does not match this delivery");
        if (session) await tracker.updateSession(session, options);
        return { id: update.id };
      }
      const receipt = await tracker.createActivity(update, options);
      if (update.id !== undefined) posted.set(update.id, update.body);
      if (session) await tracker.updateSession(session, options);
      return receipt;
    },
    async createElicitation(question, options) {
      if (options?.reconcile && question.id !== undefined && posted.has(question.id))
        return { id: question.id };
      const receipt = await tracker.createElicitation(question, options);
      if (question.id !== undefined) posted.set(question.id, question.body);
      return receipt;
    },
    updateSession: (update, options) => tracker.updateSession(update, options),
    createSessionOnIssue: (input, options) => tracker.createSessionOnIssue(input, options),
  };
  return { tracker, sessions };
}

function overridesWithoutSettings<T extends { settings?: unknown }>(value: T): Omit<T, "settings"> {
  const { settings: _settings, ...rest } = value;
  return rest;
}

function linearInstance(
  options: Parameters<typeof createLinearIssueProvider>[0] & { mirror: LinearSessionMirror },
): IssueProviderInstance {
  return {
    instance: LINEAR_PROVIDER,
    definition: linearSourceDefinition,
    provider: createLinearIssueProvider(options),
    sessionMirror: options.mirror,
  };
}

function mirrorFixture(
  overrides: Partial<Omit<LinearSessionMirrorOptions, "settings">> & {
    settings?: LinearMirrorSettings;
  } = {},
) {
  const { tracker, sessions } = reconcilingTracker();
  const state = createMemoryLinearMirrorState();
  const settings = overrides.settings ?? { mirror: true, detail: "standard" };
  const mirror = createLinearSessionMirror({
    instance: LINEAR_PROVIDER,
    sessions,
    state,
    sessionUrl: (sessionId) => `https://paws.example/sessions/${sessionId}`,
    now: () => NOW,
    ...overridesWithoutSettings(overrides),
    settings: async () => settings,
  });
  return { tracker, state, mirror };
}

function event(
  part: Record<string, unknown> & { kind: SessionMirrorEvent["kind"] },
  index: number,
  sessionId = "paws-session-1",
): SessionMirrorEvent {
  return {
    eventId: `${sessionId}:${index}`,
    sessionId,
    itemId: "item-1",
    issue: ISSUE,
    sequence: index,
    occurredAtMs: NOW + index,
    ...part,
  } as SessionMirrorEvent;
}

function expectAllOk(checks: readonly IssueProviderContractCheck[]) {
  expect(
    checks.filter((check) => !check.ok).map((check) => `${check.name}: ${check.detail}`),
  ).toEqual([]);
  expect(checks.length).toBeGreaterThan(0);
}

function signed(payload: Record<string, unknown>, deliveryId: string): IssueWebhookRequest {
  const body = JSON.stringify(payload);
  return {
    headers: {
      "content-type": "application/json",
      "linear-delivery": deliveryId,
      "linear-signature": createHmac("sha256", SECRET).update(body).digest("hex"),
    },
    body: new TextEncoder().encode(body),
    receivedAtMs: NOW,
  };
}

function tamper(request: IssueWebhookRequest): IssueWebhookRequest {
  const body = new TextDecoder().decode(request.body).replace("}", ',"tampered":true}');
  return { ...request, body: new TextEncoder().encode(body) };
}

function sessionCreated(linearSessionId = "linear-session-1"): Record<string, unknown> {
  return {
    type: "AgentSessionEvent",
    action: "created",
    organizationId: "org-1",
    createdAt: new Date(NOW - 1_000).toISOString(),
    agentSession: {
      id: linearSessionId,
      issue: { id: ISSUE.externalId, identifier: ISSUE.key },
      creatorId: "linear-2",
      createdAt: new Date(NOW - 1_000).toISOString(),
    },
    webhookTimestamp: NOW,
  };
}

function prompted(input: {
  linearSessionId?: string;
  activityId: string;
  body: string;
  actorId?: string | null;
  sourceCommentId?: string;
}): Record<string, unknown> {
  return {
    type: "AgentSessionEvent",
    action: "prompted",
    organizationId: "org-1",
    createdAt: new Date(NOW).toISOString(),
    agentSession: {
      id: input.linearSessionId ?? "linear-session-1",
      issue: { id: ISSUE.externalId, identifier: ISSUE.key },
    },
    agentActivity: {
      id: input.activityId,
      createdAt: new Date(NOW).toISOString(),
      content: { type: "prompt", body: input.body },
      ...(input.sourceCommentId ? { sourceCommentId: input.sourceCommentId } : {}),
      ...(input.actorId === null ? {} : { userId: input.actorId ?? "linear-2" }),
    },
    webhookTimestamp: NOW,
  };
}

function commented(
  input: {
    id?: string;
    body?: string;
    userId?: string;
    parentId?: string;
    createdAtMs?: number;
    data?: Record<string, unknown>;
    actorType?: string;
    action?: string;
  } = {},
): Record<string, unknown> {
  const at = new Date(input.createdAtMs ?? NOW).toISOString();
  const userId = input.userId ?? "linear-2";
  return {
    type: "Comment",
    action: input.action ?? "create",
    organizationId: "org-1",
    createdAt: at,
    actor: { id: userId, type: input.actorType ?? "user" },
    data: {
      id: input.id ?? "comment-1",
      body: input.body ?? "Keep the old name.",
      issueId: ISSUE.externalId,
      userId,
      createdAt: at,
      updatedAt: at,
      ...(input.parentId ? { parentId: input.parentId } : {}),
      ...input.data,
    },
    webhookTimestamp: NOW,
  };
}

const accepted = (input: Partial<AcceptedLinearEvent>): AcceptedLinearEvent => ({
  dedupeKey: "activity:a-1",
  deliveryId: "delivery-1",
  source: "webhook",
  action: "prompted",
  sessionId: "linear-session-1",
  issueId: ISSUE.externalId,
  activityId: "a-1",
  actorId: "linear-2",
  body: "Use the blue palette.",
  signal: null,
  updatedAtMs: NOW,
  payload: "{}",
  ...input,
});

const bodies = (progress: readonly ProgressUpdate[], sessionId = "linear-session-1") =>
  progress.filter((entry) => entry.sessionId === sessionId).map((entry) => entry.body);

describe("the Linear session mirror contract", () => {
  test("the Linear plugin's mirror passes", async () => {
    const { tracker, sessions } = reconcilingTracker();
    const state = createMemoryLinearMirrorState();
    await state.mapId("agent-session", "linear-session-1", "contract-session-1");
    await state.mapId("agent-session", "linear-session-2", "contract-session-2");
    const mirror = createLinearSessionMirror({
      instance: LINEAR_PROVIDER,
      sessions,
      state,
      settings: async () => ({ mirror: true, detail: "detailed" }),
      now: () => NOW,
    });
    const instance = linearInstance({
      tracker,
      webhookSecret: async () => SECRET,
      connection: async () => ({ connected: true }),
      mirror,
      now: () => NOW,
    });
    const shown = new Map<string, string[]>();
    const posts = () => tracker.progress.length + tracker.questions.length;
    const watched = {
      async deliver(entry: SessionMirrorEvent) {
        const before = posts();
        await mirror.deliver(entry);
        if (posts() > before)
          shown.set(entry.sessionId, [...(shown.get(entry.sessionId) ?? []), entry.eventId]);
      },
    };
    const shownEventIds = async (sessionId: string) => shown.get(sessionId) ?? [];
    const delivery = (sessionId: string) =>
      signed(
        prompted({
          linearSessionId:
            sessionId === "contract-session-1" ? "linear-session-1" : "linear-session-2",
          activityId: `prompt-${sessionId}`,
          body: "Use the blue palette.",
        }),
        `delivery-${sessionId}`,
      );
    expectAllOk(
      await runSessionMirrorContract({
        mirror: watched,
        provider: instance.provider,
        instance: LINEAR_PROVIDER,
        issue: ISSUE,
        signedSessionWebhook: delivery,
        tamperedSessionWebhook: (sessionId) => tamper(delivery(sessionId)),
        shownEventIds,
      }),
    );
    expect(instance).toMatchObject({ instance: "linear", sessionMirror: mirror });
  });
});

describe("the Linear session mirror", () => {
  test.each([
    "reply:remaining",
    "outbox:reply:remaining",
    "outbox:plan-filed",
    "outbox:split-filed",
    "merged:split",
  ])("%s links lead back to Paws from Linear", async (source) => {
    const { tracker, mirror } = mirrorFixture();
    await mirror.delegated({ linearSessionId: "s", issueId: ISSUE.externalId, createdAtMs: NOW });
    await mirror.deliver(event({ kind: "session_started" }, 1));
    const body = "[P-1](</dashboard/issues/P-1>)";
    const eventId = `activity:${source}:item-1`;
    await mirror.deliver(event({ kind: "response", eventId, body, pawsLinks: true }, 2));
    expect(tracker.progress.at(-1)?.body).toBe(
      "[P-1](<https://paws.example/dashboard/issues/P-1>)",
    );
  });

  test("a delegation is acknowledged at once and shows the Paws session that starts on it", async () => {
    const { tracker, mirror } = mirrorFixture();
    await mirror.delegated({
      linearSessionId: "linear-session-1",
      issueId: ISSUE.externalId,
      createdAtMs: NOW - 1_000,
    });
    expect(tracker.progress).toHaveLength(1);
    expect(tracker.progress[0]).toMatchObject({ sessionId: "linear-session-1", kind: "thought" });

    await mirror.deliver(event({ kind: "session_started" }, 1));
    expect(tracker.progress).toHaveLength(1);
    await mirror.deliver(event({ kind: "thought", body: "Reading the issue." }, 2));
    await mirror.deliver(
      event({ kind: "plan", steps: [{ content: "Implement", status: "inProgress" }] }, 3),
    );
    await mirror.deliver(event({ kind: "response", body: "The change is ready." }, 4));
    await mirror.deliver(event({ kind: "summary", body: "Made\nthe widget blue." }, 5));
    expect(bodies(tracker.progress).slice(1)).toEqual([
      "Reading the issue.",
      "The change is ready.",
    ]);
    expect(tracker.sessionUpdates).toEqual([
      {
        sessionId: "linear-session-1",
        addedExternalUrls: [
          { label: "Paws session", url: "https://paws.example/sessions/paws-session-1" },
        ],
      },
      {
        sessionId: "linear-session-1",
        plan: [{ content: "Implement", status: "inProgress" }],
      },
      { sessionId: "linear-session-1", summary: "Made the widget blue." },
    ]);

    await mirror.deliver(event({ kind: "thought", body: "Reading the issue." }, 2));
    await mirror.deliver(event({ kind: "response", body: "The change is ready." }, 4));
    expect(bodies(tracker.progress)).toHaveLength(3);
  });

  test("a session that starts long after its delegation still shows its updates", async () => {
    let now = NOW;
    const { tracker, mirror } = mirrorFixture({ now: () => now });
    await mirror.delegated({
      linearSessionId: "linear-session-1",
      issueId: ISSUE.externalId,
      createdAtMs: NOW,
    });
    now = NOW + 5 * 60_000;
    await mirror.deliver(event({ kind: "session_started" }, 1));
    await mirror.deliver(event({ kind: "thought", body: "Reading the issue." }, 2));
    expect(bodies(tracker.progress)).toEqual(["Picked up this issue.", "Reading the issue."]);
    expect(tracker.sessionUpdates).toHaveLength(1);
  });

  test("updates from before the start show, but not those from before the delegation", async () => {
    const { tracker, mirror } = mirrorFixture();
    await mirror.delegated({
      linearSessionId: "linear-session-1",
      issueId: ISSUE.externalId,
      createdAtMs: NOW,
    });
    await mirror.deliver(event({ kind: "thought", body: "Old work." }, -1, "paws-session-0"));
    await mirror.deliver(event({ kind: "session_ended", outcome: "failed" }, 1, "paws-session-0"));
    await mirror.deliver(event({ kind: "thought", body: "Requested an issue VM on boat." }, 1));
    await mirror.deliver(event({ kind: "session_started" }, 2));
    await mirror.deliver(event({ kind: "thought", body: "Reading the issue." }, 3));
    expect(bodies(tracker.progress)).toEqual([
      "Picked up this issue.",
      "Requested an issue VM on boat.",
      "Reading the issue.",
    ]);
    expect(tracker.sessionUpdates[0]).toMatchObject({
      addedExternalUrls: [{ url: "https://paws.example/sessions/paws-session-1" }],
    });
  });

  test("a Paws session with no delegation shows nowhere", async () => {
    const { tracker, mirror } = mirrorFixture();
    await mirror.deliver(event({ kind: "session_started" }, 1));
    await mirror.deliver(event({ kind: "thought", body: "Reading the issue." }, 2));
    expect(tracker.progress).toEqual([]);
  });

  test("one Linear session shows one Paws session", async () => {
    const { tracker, mirror } = mirrorFixture();
    await mirror.delegated({
      linearSessionId: "linear-session-1",
      issueId: ISSUE.externalId,
      createdAtMs: NOW,
    });
    await mirror.deliver(event({ kind: "session_started" }, 1));
    await mirror.deliver(event({ kind: "session_started" }, 1, "paws-session-2"));
    await mirror.deliver(event({ kind: "thought", body: "Second." }, 2, "paws-session-2"));
    expect(bodies(tracker.progress)).not.toContain("Second.");
  });

  test("Linear updates set how much shows", async () => {
    const quiet = mirrorFixture({ settings: { mirror: true, detail: "quiet" } });
    await quiet.mirror.delegated({
      linearSessionId: "linear-session-1",
      issueId: ISSUE.externalId,
      createdAtMs: NOW,
    });
    for (const [index, part] of [
      { kind: "session_started" },
      { kind: "thought", body: "Reading the issue." },
      { kind: "action", body: "Ran the tests." },
      { kind: "error", body: "The first push was refused." },
      { kind: "response", body: "The change is ready." },
    ].entries())
      await quiet.mirror.deliver(event(part as never, index + 1));
    expect(bodies(quiet.tracker.progress).slice(1)).toEqual([
      "The first push was refused.",
      "The change is ready.",
    ]);

    const detailed = mirrorFixture({
      settings: { mirror: true, detail: "standard" },
      activityDetail: (kind, key) =>
        key.startsWith("tool-detail:") ? "detailed" : kind === "response" ? "quiet" : "standard",
    });
    await detailed.mirror.delegated({
      linearSessionId: "linear-session-1",
      issueId: ISSUE.externalId,
      createdAtMs: NOW,
    });
    await detailed.mirror.deliver(event({ kind: "session_started" }, 1));
    await detailed.mirror.deliver({
      ...event({ kind: "action", body: "Read src/a.ts" }, 2),
      eventId: "activity:tool-detail:1",
    });
    await detailed.mirror.deliver(event({ kind: "action", body: "Ran the tests." }, 3));
    expect(bodies(detailed.tracker.progress).slice(1)).toEqual(["Ran the tests."]);
  });

  test("an event's level wins over the install's, and an interim response shows as a thought", async () => {
    const { tracker, mirror } = mirrorFixture({ settings: { mirror: true, detail: "quiet" } });
    await mirror.delegated({ linearSessionId: "agent-1", issueId: "issue-1", createdAtMs: NOW });
    await mirror.deliver(event({ kind: "session_started" }, 1));
    await mirror.deliver(event({ kind: "thought", body: "stored before levels" }, 2));
    await mirror.deliver(event({ kind: "thought", body: "with a level", level: "standard" }, 3));
    await mirror.deliver(
      event({ kind: "response", body: "A reply", level: "quiet", interim: true }, 4),
    );
    expect(tracker.progress.slice(1).map((entry) => [entry.kind, entry.body])).toEqual([
      ["thought", "with a level"],
      ["thought", "A reply"],
    ]);
  });

  test("switched off, the Linear session shows the acknowledgement and the links only", async () => {
    const { tracker, mirror } = mirrorFixture({ settings: { mirror: false, detail: "detailed" } });
    await mirror.delegated({
      linearSessionId: "linear-session-1",
      issueId: ISSUE.externalId,
      createdAtMs: NOW,
    });
    await mirror.deliver(event({ kind: "session_started" }, 1));
    await mirror.deliver(event({ kind: "thought", body: "Reading the issue." }, 2));
    await mirror.deliver(event({ kind: "response", body: "The change is ready." }, 3));
    await mirror.deliver(
      event(
        {
          kind: "question_opened",
          questionId: "q-1",
          body: "Which colour?",
          options: [],
          answerable: true,
        },
        4,
      ),
    );
    await mirror.addLink(ISSUE.externalId, { label: "pmdroid/paws-app #1", url: "https://x/1" });
    expect(tracker.progress).toHaveLength(1);
    expect(tracker.questions).toEqual([]);
    expect(tracker.sessionUpdates).toEqual([
      {
        sessionId: "linear-session-1",
        addedExternalUrls: [
          { label: "Paws session", url: "https://paws.example/sessions/paws-session-1" },
        ],
      },
      {
        sessionId: "linear-session-1",
        addedExternalUrls: [{ label: "pmdroid/paws-app #1", url: "https://x/1" }],
      },
    ]);
  });

  test("the plugin's settings read the switch and the detail level", () => {
    expect(linearMirrorSettings(undefined)).toEqual({
      mirror: true,
      mirrorQuestions: true,
      detail: "standard",
    });
    expect(
      linearMirrorSettings({ session_mirror: false, mirrorQuestions: false, updates: "quiet" }),
    ).toEqual({
      mirror: false,
      mirrorQuestions: false,
      detail: "quiet",
    });
    expect(linearMirrorSettings({ updates: "loud" })).toEqual({
      mirror: true,
      mirrorQuestions: true,
      detail: "standard",
    });
  });

  test("a question shows as an elicitation, and an answer given in Paws leaves a note", async () => {
    const { tracker, mirror } = mirrorFixture();
    await mirror.delegated({
      linearSessionId: "linear-session-1",
      issueId: ISSUE.externalId,
      createdAtMs: NOW,
    });
    await mirror.deliver(event({ kind: "session_started" }, 1));
    await mirror.deliver(
      event(
        {
          kind: "question_opened",
          questionId: "q-1",
          body: "Which colour?",
          options: [
            { value: "Blue", label: "Blue" },
            { value: "Green", label: "Green" },
          ],
          answerable: true,
        },
        2,
      ),
    );
    expect(tracker.questions).toEqual([
      expect.objectContaining({
        sessionId: "linear-session-1",
        questionId: "q-1",
        body: "Which colour?",
        options: [
          { label: "Blue", value: "Blue" },
          { label: "Green", value: "Green" },
        ],
      }),
    ]);
    await mirror.deliver(
      event(
        { kind: "question_answered", questionId: "q-1", answer: "Blue", answeredByName: "Pat" },
        3,
      ),
    );
    expect(bodies(tracker.progress).at(-1)).toBe("Answered in Paws by Pat: Blue");
    expect(await mirror.fromWebhook(accepted({}))).toEqual([
      expect.objectContaining({ kind: "message", body: "Use the blue palette." }),
    ]);
  });

  test("with questions kept in Paws, neither the question nor its answer shows in Linear", async () => {
    const { tracker, mirror } = mirrorFixture({
      settings: { mirror: true, mirrorQuestions: false, detail: "standard" },
    });
    await mirror.delegated({
      linearSessionId: "linear-session-1",
      issueId: ISSUE.externalId,
      createdAtMs: NOW,
    });
    await mirror.deliver(event({ kind: "session_started" }, 1));
    const before = tracker.progress.length;
    const opened = { kind: "question_opened", questionId: "q-1", body: "Which colour?" } as const;
    await mirror.deliver(event({ ...opened, options: [], answerable: true }, 2));
    const answered = { kind: "question_answered", questionId: "q-1", answer: "Blue" } as const;
    await mirror.deliver(event({ ...answered, answeredByName: "Pat" }, 3));
    expect(tracker.questions).toEqual([]);
    expect(tracker.progress).toHaveLength(before);
    expect(await mirror.fromWebhook(accepted({}))).toMatchObject([{ kind: "message" }]);
  });

  test("a prompt while a question is open is its answer, and Linear's own answer is not posted back", async () => {
    const { tracker, mirror } = mirrorFixture();
    await mirror.delegated({
      linearSessionId: "linear-session-1",
      issueId: ISSUE.externalId,
      createdAtMs: NOW,
    });
    await mirror.deliver(event({ kind: "session_started" }, 1));
    await mirror.deliver(
      event(
        {
          kind: "question_opened",
          questionId: "q-1",
          body: "Which colour?",
          options: [],
          answerable: true,
        },
        2,
      ),
    );
    expect(await mirror.fromWebhook(accepted({ body: "  Blue " }))).toEqual([
      {
        instance: "linear",
        eventId: "activity:a-1",
        sessionId: "paws-session-1",
        kind: "answer",
        questionId: "q-1",
        body: "Blue",
        actor: { id: "linear-2" },
        occurredAtMs: NOW,
      },
    ]);
    const before = tracker.progress.length;
    await mirror.deliver(
      event(
        { kind: "question_answered", questionId: "q-1", answer: "Blue", answeredByName: "Pat" },
        3,
      ),
    );
    expect(tracker.progress).toHaveLength(before);
  });

  test("a missed /paws stop prompt stops instead of answering an open question", async () => {
    const { mirror } = mirrorFixture();
    await mirror.delegated({
      linearSessionId: "linear-session-1",
      issueId: ISSUE.externalId,
      createdAtMs: NOW,
    });
    await mirror.deliver(event({ kind: "session_started" }, 1));
    await mirror.deliver(
      event(
        {
          kind: "question_opened",
          questionId: "q-1",
          body: "Which colour?",
          options: [],
          answerable: true,
        },
        2,
      ),
    );
    const body = " /paws stop ";
    const events = await mirror.fromPoll({
      sessions: [],
      activities: [
        {
          id: "stop",
          issueId: ISSUE.externalId,
          sessionId: "linear-session-1",
          actorId: "linear-2",
          body,
          signal: null,
          updatedAtMs: NOW,
        },
      ],
      comments: [
        { id: "other", issueId: ISSUE.externalId, authorId: "linear-2", body, updatedAtMs: NOW },
      ],
    });
    expect(events).toMatchObject([
      {
        kind: "stop",
        eventId: "activity:stop",
        sessionId: "paws-session-1",
        actor: { id: "linear-2" },
      },
    ]);
  });

  test("a message a person sent in Linear is not posted back to Linear", async () => {
    const { tracker, mirror } = mirrorFixture();
    await mirror.delegated({
      linearSessionId: "linear-session-1",
      issueId: ISSUE.externalId,
      createdAtMs: NOW,
    });
    await mirror.deliver(event({ kind: "session_started" }, 1));
    await mirror.deliver({
      ...event({ kind: "thought", body: "Pat sent a message: hi" }, 2),
      origin: { instance: "linear", eventId: "activity:a-1" },
    } as SessionMirrorEvent);
    await mirror.deliver({
      ...event({ kind: "thought", body: "Sam sent a message: hello" }, 3),
      origin: { instance: "other-source", eventId: "x" },
    } as SessionMirrorEvent);
    expect(bodies(tracker.progress).slice(1)).toEqual(["Sam sent a message: hello"]);
  });

  test("a stop or a Paws stop command comes back as a stop; an unknown session or actor does not", async () => {
    const { mirror } = mirrorFixture();
    await mirror.delegated({
      linearSessionId: "linear-session-1",
      issueId: ISSUE.externalId,
      createdAtMs: NOW,
    });
    await mirror.deliver(event({ kind: "session_started" }, 1));
    expect(await mirror.fromWebhook(accepted({ signal: "stop", body: null }))).toEqual([
      expect.objectContaining({ kind: "stop", sessionId: "paws-session-1" }),
    ]);
    expect(await mirror.fromWebhook(accepted({ sessionId: "linear-elsewhere" }))).toEqual([]);
    expect(await mirror.fromWebhook(accepted({ actorId: null }))).toEqual([]);
    expect(await mirror.fromWebhook(accepted({ action: "created" }))).toEqual([]);
  });

  test("the session's end shows a stop or a failure", async () => {
    const { tracker, mirror } = mirrorFixture();
    await mirror.delegated({
      linearSessionId: "linear-session-1",
      issueId: ISSUE.externalId,
      createdAtMs: NOW,
    });
    await mirror.deliver(event({ kind: "session_started" }, 1));
    expect(await mirror.delegationAt(ISSUE.externalId)).toBeNull();
    await mirror.observeDelegate(ISSUE.externalId, NOW);
    expect(await mirror.delegationAt(ISSUE.externalId)).toBe(NOW);
    await mirror.deliver(event({ kind: "session_ended", outcome: "cancelled" }, 2));
    expect(await mirror.delegationAt(ISSUE.externalId)).toBeNull();
    expect(bodies(tracker.progress).at(-1)).toBe("Stopped.");
  });

  test("a later session never inherits the old delegation or its withdrawal", async () => {
    const { mirror } = mirrorFixture();
    const issueId = ISSUE.externalId;
    await mirror.delegated({ issueId, linearSessionId: "first", createdAtMs: NOW });
    await mirror.observeDelegate(issueId, NOW);
    await mirror.delegated({ issueId, linearSessionId: "second", createdAtMs: NOW + 10 });
    expect(await mirror.delegationAt(issueId)).toBeNull();
    await mirror.observeDelegate(issueId, NOW + 11);
    await mirror.clearDelegate(issueId, NOW + 5);
    expect(await mirror.delegationAt(issueId)).toBe(NOW + 11);
    await mirror.clearDelegate(issueId, NOW + 12);
    expect(await mirror.delegationAt(issueId)).toBeNull();
  });

  test("the catch-up read finds a missed delegation and a missed prompt", async () => {
    const { tracker, mirror } = mirrorFixture();
    const sighting: Pick<IntakeSighting, "activities" | "sessions"> = {
      sessions: [
        {
          id: "linear-session-1",
          issueId: ISSUE.externalId,
          createdAtMs: NOW - 5_000,
          updatedAtMs: NOW - 5_000,
        },
      ],
      activities: [],
    };
    expect(await mirror.fromPoll(sighting)).toEqual([]);
    await mirror.deliver(event({ kind: "session_started" }, 1));
    expect(tracker.progress).toHaveLength(1);
    expect(
      await mirror.fromPoll({
        sessions: [],
        activities: [
          {
            id: "a-2",
            actorId: "linear-2",
            activityCreatedAtMs: NOW,
            issueId: ISSUE.externalId,
            sessionId: "linear-session-1",
            body: "Also update the docs.",
            signal: null,
            updatedAtMs: NOW,
          },
        ],
      }),
    ).toEqual([
      {
        instance: "linear",
        eventId: "activity:a-2",
        sessionId: "paws-session-1",
        kind: "message",
        body: "Also update the docs.",
        actor: { id: "linear-2" },
        occurredAtMs: NOW,
      },
    ]);
    // Why: A missed comment has the event id its webhook would have.
    expect(
      await mirror.fromPoll({
        sessions: [],
        activities: [],
        comments: [
          {
            id: "c-1",
            issueId: ISSUE.externalId,
            body: "Keep the old name.",
            updatedAtMs: NOW,
            authorId: "linear-2",
            authorApp: false,
          },
          {
            id: "c-2",
            issueId: ISSUE.externalId,
            body: "Done.",
            updatedAtMs: NOW,
            authorId: "app-user",
            authorApp: true,
          },
        ],
      }),
    ).toMatchObject([{ eventId: "comment:c-1", kind: "message", body: "Keep the old name." }]);
  });

  test("Start Linear session opens one on the issue and shows the Paws session there", async () => {
    const { tracker, mirror } = mirrorFixture();
    const { linearSessionId } = await mirror.startSession({
      sessionId: "paws-session-1",
      issueId: ISSUE.externalId,
    });
    expect(await mirror.delegationAt(ISSUE.externalId)).toBeNull();
    expect(tracker.issueSessions).toEqual([
      {
        issueId: ISSUE.externalId,
        externalUrls: [
          { label: "Paws session", url: "https://paws.example/sessions/paws-session-1" },
        ],
      },
    ]);
    expect(
      await mirror.startSession({ sessionId: "paws-session-1", issueId: ISSUE.externalId }),
    ).toEqual({ linearSessionId });
    await mirror.deliver(event({ kind: "thought", body: "Reading the issue." }, 2));
    expect(bodies(tracker.progress, linearSessionId)).toEqual(["Reading the issue."]);
  });
});

describe("the Linear plugin in Paws", () => {
  let store: { db: Db; close(): Promise<void> };
  let db: Db;
  let stops: { stop(): Promise<void> }[];
  const now = () => NOW;

  beforeEach(async () => {
    store = await tempStore();
    db = withTrackers(store.db, [linearSourceDefinition]);
    stops = [];
    await seed(
      db,
      (q) =>
        q.orm
          .insert(q.t.workspace)
          .values({ id: "ws", linearOrganizationId: "org", name: "Kyku", createdAt: NOW }),
      (q) =>
        q.orm.insert(q.t.workspaceUser).values({
          id: "user-2",
          linearUserId: "linear-2",
          name: "Pat",
          email: "pat@example.com",
        }),
    );
    await syncWorkspaceMember(db, {
      workspaceId: "ws",
      userId: "user-2",
      role: "member",
      active: true,
      teamIds: ["team"],
      now: NOW,
    });
  });

  afterEach(async () => {
    for (const entry of stops) await entry.stop();
    await store.close();
  });

  async function paws() {
    const { tracker, sessions } = reconcilingTracker();
    const state = createMemoryLinearMirrorState();
    const linearMirror = createLinearSessionMirror({
      instance: LINEAR_PROVIDER,
      sessions,
      state,
      settings: async () => ({ mirror: true, detail: "standard" }),
      activityDetail: (kind, key) => activityDetail(kind, key.replace(/^outbox:/, "")),
      sessionThread: async (commentId) => commentId === "session-root",
      now,
    });
    const linear = linearInstance({
      tracker,
      webhookSecret: async () => SECRET,
      users: async (id) =>
        id === "linear-2" ? { id, name: "Pat", email: "pat@example.com" } : null,
      connection: async () => ({ connected: true }),
      mirror: linearMirror,
      now,
    });
    const followUps: { itemId: string; body: string }[] = [];
    const fake = new FakeClock(NOW + 1_000);
    const orchestrator = attachOrchestrator({
      readRepositoryConfig: fixtureRepositoryConfig,
      store: db,
      jobs: new JobLoop(db, fake),
      outbox: new OutboxDispatcher(db, fake),
      pawsRoot: "/tmp/paws-linear-session-mirror",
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
      issueProviders: [linear],
      now,
      acts: sessionPageActs({
        db,
        send: () => (input) => orchestrator.sendFromPaws(input),
        submit: () => (input) => orchestrator.answerFromPaws(input),
        stop: () => controls.stopAs,
        now,
      }),
    });
    stops.push(mirror, intake);
    const send = async (payload: Record<string, unknown>, deliveryId: string) => {
      const raw = signed(payload, deliveryId);
      const response = await intake.handleWebhook(
        LINEAR_PROVIDER,
        new Request("https://paws.example/webhooks/linear", {
          method: "POST",
          headers: raw.headers,
          body: raw.body,
        }),
      );
      expect(response.status).toBe(200);
      await mirror.apply();
    };
    return { mirror, tracker, followUps, send, orchestrator };
  }

  async function linearItem(id: string, queued = false) {
    await insertQueuedItem(db, { id, title: "Sort widgets" });
    await seed(db, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({
          linearIssueId: null,
          linearIdentifier: null,
          sessionKey: null,
          issueProvider: LINEAR_PROVIDER,
          teamId: "team",
          issueExternalId: ISSUE.externalId,
          issueKey: ISSUE.key,
        })
        .where(eq(q.t.workItem.id, id)),
    );
    await seed(db, (q) =>
      q.orm.insert(q.t.workStart).values({
        itemId: id,
        workspaceId: "ws",
        idempotencyKey: id,
        mode: "code",
        proposedBy: "user-2",
        proposedAt: NOW,
        startedBy: "user-2",
        startedAt: NOW,
      }),
    );
    if (!queued) await beginImplementRun(db, id, NOW);
    return (await getWorkItem(db, id))!;
  }

  const says = (itemId: string, kind: "thought" | "response", body: string, key: string = kind) =>
    enqueueOutboxOnce(db, {
      target: "linear",
      op: "activity",
      orderingKey: itemId,
      idempotencyKey: `${key}:${itemId}:${body}`,
      payload: { kind, body, itemId },
      now: NOW,
    });

  test("a queued Linear reply is acknowledged once and reaches the first running agent", async () => {
    const { mirror, tracker, followUps, send, orchestrator } = await paws();
    await mirror.sync();
    await send(sessionCreated(), "delivery-created");
    const item = await linearItem("waiting-for-slot", true);
    await says(item.id, "thought", "Waiting for capacity.");
    await mirror.deliver();
    const payload = prompted({ activityId: "prompt-early", body: "Keep the green badge." });
    await send(payload, "early");
    await send(payload, "repeat");
    await mirror.deliver();
    expect(followUps).toEqual([]);
    expect(tracker.progress.filter((entry) => entry.body?.includes("next turn"))).toMatchObject([
      { kind: "thought" },
    ]);
    await beginImplementRun(db, item.id, NOW + 1);
    await orchestrator.deliverPendingSessionMessages(item.id);
    await orchestrator.deliverPendingSessionMessages(item.id);
    await mirror.deliver();
    expect(followUps).toEqual([{ itemId: item.id, body: "Keep the green badge." }]);
    expect(bodies(tracker.progress).filter((body) => body?.includes("green badge"))).toEqual([]);
  });

  test("a delegated Linear issue's agent session shows the Paws session and takes a message, an answer and a stop", async () => {
    const { mirror, tracker, followUps, send } = await paws();
    await mirror.sync();
    await send(sessionCreated(), "delivery-created");
    const item = await linearItem("linear-item-1");
    await says(item.id, "thought", "Reading the issue.");
    await mirror.deliver();
    expect(bodies(tracker.progress).slice(1)).toEqual(["Reading the issue."]);

    await send(
      prompted({ activityId: "prompt-1", body: "Use the blue palette." }),
      "delivery-prompt-1",
    );
    expect(followUps).toEqual([{ itemId: item.id, body: "Use the blue palette." }]);
    await mirror.deliver();
    expect(bodies(tracker.progress).filter((body) => body?.includes("sent a message"))).toEqual([]);

    await applyWorkItemEvent(db, item.id, "blocking_question");
    const { question } = await askPg(
      db,
      { itemId: item.id, runId: null, sessionId: item.sessionId },
      "agent",
      "Should grey count as a colour?",
      { options: ["Yes", "No"], now: NOW },
    );
    await mirror.deliver();
    expect(tracker.questions.map((entry) => entry.body)).toEqual([
      "Should grey count as a colour?",
    ]);
    await send(prompted({ activityId: "prompt-2", body: "Yes" }), "delivery-prompt-2");
    expect(await getQuestion(db, question.id)).toMatchObject({
      status: "answered",
      answer: "Yes",
    });
    await mirror.deliver();
    expect(bodies(tracker.progress).filter((body) => body?.startsWith("Answered in Paws"))).toEqual(
      [],
    );

    await send(prompted({ activityId: "prompt-3", body: "/paws stop" }), "delivery-prompt-3");
    expect((await getWorkItem(db, item.id))!.state).toBe("cancelled");
    await mirror.deliver();
    expect(bodies(tracker.progress).at(-1)).toBe("Stopped.");
  });

  test("a member's comment on the issue reaches the running work once", async () => {
    const { mirror, followUps, send } = await paws();
    await mirror.sync();
    await send(sessionCreated(), "delivery-created");
    const item = await linearItem("linear-item-1");
    await mirror.deliver();

    await send(commented({ id: "early", createdAtMs: NOW - 60_000 }), "early");
    await send(commented({ id: "own", userId: "app-user", actorType: "app" }), "own");
    await send(commented({ id: "bot", data: { botActor: { id: "github" } } }), "bot");
    await send(commented({ id: "stranger", userId: "linear-9" }), "stranger");
    await send(commented({ id: "stop", body: "/paws stop" }), "stop");
    await send(commented({ id: "gone", action: "remove" }), "gone");
    await send(commented({ id: "thread", parentId: "session-root" }), "thread");
    await send(commented({ id: "elsewhere", data: { issueId: "issue-2" } }), "elsewhere");
    expect(followUps).toEqual([]);

    await send(commented(), "comment");
    await send(commented(), "comment");
    await send(commented({ action: "update", body: "Keep the old name, please." }), "edited");
    await send(commented({ id: "reply", body: "And its tests.", parentId: "person" }), "reply");
    expect(followUps).toEqual([
      { itemId: item.id, body: "Keep the old name." },
      { itemId: item.id, body: "And its tests." },
    ]);
  });

  test("one text that comes as a comment and a prompt reaches the work once", async () => {
    const { mirror, followUps, send } = await paws();
    await mirror.sync();
    await send(sessionCreated(), "delivery-created");
    const item = await linearItem("linear-item-1");
    await mirror.deliver();
    const both = (id: string) => [
      commented({ id, body: id }),
      prompted({ activityId: `prompt-${id}`, body: id, sourceCommentId: id }),
    ];
    for (const payload of [...both("first"), ...both("second").reverse()])
      await send(payload, `delivery-${JSON.stringify(payload).length}-${followUps.length}`);
    expect(followUps).toEqual([
      { itemId: item.id, body: "first" },
      { itemId: item.id, body: "second" },
    ]);
  });

  type Updates = LinearMirrorSettings["detail"];

  const choose = (userId: string | null, updates: Updates) =>
    userId === null
      ? saveTrackerValues(db, { updates }, LINEAR)
      : saveOwnTrackerValues(db, userId, { updates }, LINEAR);

  test.each<[Updates, string[]]>([
    ["quiet", ["Done."]],
    ["standard", ["Reading the issue.", "Done."]],
    ["detailed", ["Reading the issue.", "Ran the tests.", "Done."]],
  ])("the %s level decides which updates reach Linear", async (level, expected) => {
    const { mirror, tracker, send } = await paws();
    await mirror.sync();
    await send(sessionCreated(), "delivery-created");
    const item = await linearItem("linear-item-1");
    const before = bodies(tracker.progress).length;
    await choose(null, level === "quiet" ? "detailed" : "quiet");
    await choose("user-2", level);
    await says(item.id, "thought", "Reading the issue.");
    await says(item.id, "thought", "Ran the tests.", "update");
    await says(item.id, "response", "Done.");
    await mirror.deliver();
    expect(bodies(tracker.progress).slice(before)).toEqual(expected);
  });

  test("an update that is being sent while the level changes still arrives", async () => {
    const { mirror, tracker, send } = await paws();
    await mirror.sync();
    await send(sessionCreated(), "delivery-created");
    const item = await linearItem("linear-item-1");
    const create = tracker.createActivity.bind(tracker);
    tracker.createActivity = async (update, options) => {
      await choose("user-2", "quiet");
      return create(update, options);
    };
    await says(item.id, "thought", "Sent before the change.");
    await mirror.deliver();
    await says(item.id, "thought", "Said after the change.");
    await mirror.deliver();
    expect(bodies(tracker.progress)).toContain("Sent before the change.");
    expect(bodies(tracker.progress)).not.toContain("Said after the change.");
  });

  test("each member sees their own level, and one who left gets the workspace default", async () => {
    const { mirror, tracker, send } = await paws();
    await mirror.sync();
    await send(sessionCreated(), "delivery-created");
    const item = await linearItem("linear-item-1");
    await db.run((q) =>
      q.exec(
        q.orm
          .update(q.t.workItem)
          .set({ ownerUserId: "user-2" })
          .where(eq(q.t.workItem.id, item.id)),
      ),
    );
    const shown = async (body: string) => {
      await says(item.id, "thought", body);
      await mirror.deliver();
      return bodies(tracker.progress).includes(body);
    };
    expect(await shown("default")).toBe(true);
    await choose("user-2", "quiet");
    expect(await shown("own choice")).toBe(false);
    await syncWorkspaceMember(db, {
      workspaceId: "ws",
      userId: "user-2",
      role: "member",
      active: false,
      teamIds: [],
      now: NOW,
    });
    expect((await db.run((q) => itemTrackerSessionSteps(q, item.id))).updates).toBe("standard");
    await choose(null, "detailed");
    expect((await db.run((q) => itemTrackerSessionSteps(q, item.id))).updates).toBe("detailed");
  });

  test.each([
    ["pull_request", 0, "pending", ""],
    ["ci_green", 0, "green", "CI is green."],
    ["settled", 11 * 60_000, "green", "CI is green and review rounds are done."],
  ] as const)("finish %s ends the Linear session once", async (sessionDone, wait, ci, line) => {
    const { mirror, tracker, send } = await paws();
    await mirror.sync();
    await saveTrackerValues(db, { sessionDone, sessionQuietMinutes: 10 }, LINEAR);
    await send(sessionCreated(), "delivery-created");
    const item = await linearItem("linear-item-1");
    await db.run((q) =>
      q.exec(
        q.orm
          .update(q.t.workItem)
          .set({ state: "merge_queue", acceptedHead: "head-1" })
          .where(eq(q.t.workItem.id, item.id)),
      ),
    );
    await recordItemPullRequest(db, {
      itemId: item.id,
      pullNumber: 7,
      pullUrl: null,
      openedAt: NOW,
    });
    const record = (kind: "thought" | "response", key: string, body: string) =>
      db.transaction((q) =>
        recordSessionActivitySteps(q, {
          sessionId: item.sessionId,
          itemId: item.id,
          kind,
          body,
          sourceKey: `post:${key}:${item.id}:0`,
          ...activityFacts(`post:${key}:`),
          now: NOW,
        }),
      );
    const opened = sessionDone === "pull_request";
    await record(
      opened ? "response" : "thought",
      opened ? "pull-request-ready" : "pull-request-opened",
      "Opened #7.",
    );
    await record("response", "reply", "An early reply");
    if (sessionDone === "settled")
      await db.run((q) =>
        q.exec(
          q.orm.insert(q.t.pullReview).values({
            itemId: item.id,
            reviewId: 1,
            pullNumber: 7,
            state: "commented",
            body: "Rename it",
            receivedAt: NOW,
            handledAt: NOW,
            outcome: "posted",
          }),
        ),
      );
    const finish = (state: PullCi["state"], at: number) =>
      finishOpenedSessions(db, {
        now: () => at,
        readPullCi: async () => ({ state, checks: [] }) as unknown as PullCi,
        readPull: async () => ({ head: "head-1", open: true }),
      });
    const responses = async () => {
      await mirror.deliver();
      return tracker.progress
        .filter((entry) => entry.kind === "response" && entry.body !== "An early reply")
        .map((entry) => entry.body);
    };
    if (!opened) {
      await finish("pending", NOW);
      if (sessionDone === "settled") await finish("green", NOW + 60_000);
      expect(await responses()).toEqual([]);
      expect(tracker.progress.find((entry) => entry.body === "An early reply")?.kind).toBe(
        "thought",
      );
    }
    await finish(ci, NOW + wait);
    await finish(ci, NOW + wait + 1);
    expect(await responses()).toEqual([line ? `Opened #7.\n\n${line}` : "Opened #7."]);
  });
});
