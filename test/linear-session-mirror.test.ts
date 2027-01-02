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
  insertIssueVmSteps,
  recordSessionActivitySteps,
  sessionActivitySteps,
  sessionMirrorEventsSteps,
  syncSteps,
  syncWorkspaceMember,
  type Db,
} from "../src/db";
import type { issueVm } from "../src/db/schema-pg";
import { createExecutionControls } from "../src/execution-controls";
import {
  createFakeTracker,
  createLinearIssueProvider,
  createLinearSessionMirror,
  createLinearTracker,
  createMemoryLinearMirrorState,
  linearMirrorSettings,
  linearSourceDefinition,
  type AcceptedLinearEvent,
  type IntakeSighting,
  type LinearClient,
  type LinearMirrorSettings,
  type LinearSessionMirror,
  type LinearSessionMirrorOptions,
} from "../packages/plugin-linear/src/linear";
import type { ProgressUpdate } from "../src/core";
import type { PullCi } from "../packages/plugin-github/src/github";
import {
  activityDetail,
  activityFromAcpEvent,
  attachOrchestrator,
  reportIssueVmPhaseSteps,
} from "../src/loop";
import {
  post,
  postPreparingSteps,
  postWhileReporting,
  type ProgressPostState,
} from "../src/loop/progress-posts";
import { finishOpenedSessions } from "../src/loop/session-done";
import {
  runSessionMirrorContract,
  type IssueProviderContractCheck,
  type IssueProviderInstance,
  type IssueWebhookRequest,
  type SessionMirrorEvent,
  type SessionMirrorStatus,
} from "../src/plugins";
import type { SessionMirrorPlanStep } from "../src/plugins/api";
import { getQuestion } from "../src/questions";
import { sessionPageActs } from "../src/session-mirror";
import { askPg } from "./questions";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { saveOwnTrackerValues, saveTrackerValues, withTrackers } from "./tracker-settings";
import { wireSources } from "./wire-sources";
import { activityFacts } from "./message-keys";
import { SAYS } from "./status-world";

const NOW = Date.parse("2026-12-21T12:00:00.000Z");
const SECRET = "fake-linear-webhook-secret";
const ISSUE = { externalId: "issue-1", key: "PAS-1" };
const LINEAR = { definition: linearSourceDefinition };

function reconcilingTracker() {
  const tracker = createFakeTracker();
  const posted = new Map<string, string>();
  const replaced = new Set<string>();
  /* Why: Linear may forget a temporary activity at the next one, and still refuse its ID. */
  const replace = (id: string | undefined) => {
    if (id !== undefined && replaced.has(id)) throw new Error("This ID is taken");
    for (const entry of tracker.progress)
      if (entry.ephemeral && entry.id !== undefined) replaced.add(entry.id);
  };
  const said = (update: Pick<ProgressUpdate, "body" | "ephemeral">) =>
    JSON.stringify([update.body, update.ephemeral === true]);
  const sessions: LinearSessionMirrorOptions["sessions"] = {
    async createActivity(update, options, session) {
      if (
        options?.reconcile &&
        update.id !== undefined &&
        posted.has(update.id) &&
        !replaced.has(update.id)
      ) {
        if (posted.get(update.id) !== said(update))
          throw new Error("The existing Linear activity does not match this delivery");
        if (session) await tracker.updateSession(session, options);
        return { id: update.id };
      }
      replace(update.id);
      const receipt = await tracker.createActivity(update, options);
      if (update.id !== undefined) posted.set(update.id, said(update));
      if (session) await tracker.updateSession(session, options);
      return receipt;
    },
    async createElicitation(question, options) {
      if (options?.reconcile && question.id !== undefined && posted.has(question.id))
        return { id: question.id };
      replace(question.id);
      const receipt = await tracker.createElicitation(question, options);
      if (question.id !== undefined) posted.set(question.id, question.body);
      return receipt;
    },
    updateSession: (update, options) => tracker.updateSession(update, options),
    createSessionOnIssue: (input, options) => tracker.createSessionOnIssue(input, options),
  };
  return { tracker, sessions };
}

type Replaced = "kept" | "forgotten, its ID taken" | "forgotten, its ID free";

/* Why: Linear itself, as far as the real adapter asks it: it keeps each activity and answers a look by ID. What it does with a temporary one that was replaced isn't documented, so each test that depends on it says it. */
function fakeLinear(replaced: Replaced = "kept") {
  type Activity = { id: string; content: { type: string; body?: string }; ephemeral: boolean };
  const activities: Activity[] = [];
  const gone = new Set<Activity>();
  const links: unknown[] = [];
  const fault = { down: false, loseAnswer: false };
  const replaceTemporary = () => {
    if (replaced === "kept") return;
    for (const activity of activities) if (activity.ephemeral) gone.add(activity);
  };
  const client: LinearClient = {
    async query(query, variables = {}) {
      if (fault.down) throw new Error("Linear is down");
      if (query.includes("AgentActivityByCallerId"))
        return {
          agentActivities: {
            nodes: activities
              .filter((activity) => activity.id === variables["id"] && !gone.has(activity))
              .map((activity) => ({
                ...activity,
                agentSession: { id: variables["sessionId"] },
                signal: null,
                signalMetadata: null,
              })),
            pageInfo: { hasNextPage: false },
          },
        };
      const input = variables["input"] as Partial<Activity>;
      if (query.includes("agentActivityCreate")) {
        const free = (activity: Activity) =>
          replaced === "forgotten, its ID free" && gone.has(activity);
        if (activities.some((activity) => activity.id === input.id && !free(activity)))
          throw new Error("This ID is taken");
        replaceTemporary();
        activities.push({ ephemeral: false, ...input } as Activity);
        if (fault.loseAnswer) {
          fault.loseAnswer = false;
          throw new Error("Linear's answer was lost");
        }
      }
      if (query.includes("agentSessionUpdate"))
        links.push(variables["session"] ?? variables["input"]);
      return {
        agentActivityCreate: { success: true, agentActivity: { id: input.id } },
        agentSessionUpdate: { success: true, agentSession: { id: variables["id"] } },
      };
    },
  };
  return {
    activities,
    links,
    fault,
    replaceTemporary,
    sessions: createLinearTracker(client),
    shown: () => activities.map(({ content, ephemeral }) => [content.body, ephemeral]),
  };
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

const tells = (
  status: Partial<SessionMirrorStatus>,
  index: number,
  plan: readonly SessionMirrorPlanStep[] = [],
) => event({ kind: "status", status: { ...SAYS, ...status }, plan }, index);

const bodies = (progress: readonly ProgressUpdate[], sessionId = "linear-session-1") =>
  progress.filter((entry) => entry.sessionId === sessionId).map((entry) => entry.body);

const PAWS_LINK = {
  addedExternalUrls: [
    { label: "Paws session", url: "https://paws.example/sessions/paws-session-1" },
  ],
};
const delegation = {
  linearSessionId: "linear-session-1",
  issueId: ISSUE.externalId,
  createdAtMs: NOW,
};
const step = (body: string, index: number) =>
  event({ kind: "thought", body, temporary: true }, index);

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
    await mirror.deliver(tells({ line: "1 of 9 tests passed" }, 3));
    await mirror.deliver(event({ kind: "response", body: "The change is ready." }, 4));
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
        summary: "1 of 9 tests passed",
        plan: [{ content: "Build it", status: "inProgress" }],
      },
    ]);

    await mirror.deliver(event({ kind: "thought", body: "Reading the issue." }, 2));
    await mirror.deliver(event({ kind: "response", body: "The change is ready." }, 4));
    expect(bodies(tracker.progress)).toHaveLength(3);
  });

  test("a status is the headline and the list of the session, with what each step means", async () => {
    const { tracker, mirror } = mirrorFixture();
    await mirror.delegated(delegation);
    await mirror.deliver(event({ kind: "session_started" }, 1));
    const meant = [
      ...["not_started", "working", "waiting", "person", "paused"],
      ...["unknown", "failed", "done", "cancelled"],
    ] as SessionMirrorStatus["means"][];
    const steps = meant.map((means) => ({ id: means, title: "Build it", means }));
    const own = [{ content: "Rename the file", status: "completed" }] as const;
    await mirror.deliver(tells({ line: "Tests pass,\nreview runs", steps }, 2, own));
    expect(tracker.sessionUpdates.at(-1)).toEqual({
      sessionId: "linear-session-1",
      summary: "Tests pass, review runs",
      plan: [
        { content: "Rename the file", status: "completed" },
        { content: "Build it", status: "pending" },
        { content: "Build it", status: "inProgress" },
        { content: "Build it (waiting)", status: "inProgress" },
        { content: "Build it (needs a person)", status: "inProgress" },
        { content: "Build it (paused)", status: "inProgress" },
        { content: "Build it (no sign of it)", status: "inProgress" },
        { content: "Build it (failed)", status: "inProgress" },
        { content: "Build it", status: "completed" },
        { content: "Build it", status: "canceled" },
      ],
    });
  });

  test("a status shows once that the session waits for input, and when it goes on", async () => {
    const { tracker, mirror } = mirrorFixture();
    await mirror.delegated(delegation);
    await mirror.deliver(event({ kind: "session_started" }, 1));
    const waits = { means: "person", code: "approval", line: "Waits for an approval" } as const;
    await mirror.deliver(tells({ ...waits, who: "approvers" }, 2));
    await mirror.deliver(tells({ ...waits, who: "approvers", line: "Still waits" }, 3));
    expect(tracker.questions.map(({ body }) => body)).toEqual([
      "Waits for an approval. Go on with it in the Paws session.",
    ]);
    await mirror.deliver(tells({}, 4));
    await mirror.deliver(tells({ line: "2 of 9 tests passed" }, 5));
    expect(bodies(tracker.progress).slice(1)).toEqual(["Nobody has to act now. Paws goes on."]);
    await mirror.deliver(tells({ ...waits, code: "question", who: "starter" }, 6));
    expect(tracker.questions).toHaveLength(1);
  });

  test("a failed step of open work waits for input too, and a pause is not told as going on", async () => {
    const { tracker, mirror } = mirrorFixture();
    await mirror.delegated(delegation);
    await mirror.deliver(event({ kind: "session_started" }, 1));
    const failed = { means: "failed", code: "failed", line: "Failed", who: "team" } as const;
    await mirror.deliver(tells(failed, 2));
    expect(tracker.questions.map(({ body }) => body)).toEqual([
      "Failed. Go on with it in the Paws session.",
    ]);
    await mirror.deliver(tells({ means: "paused", code: "paused", line: "Paused" }, 3));
    expect(bodies(tracker.progress).slice(1)).toEqual(["Paused."]);
    await mirror.deliver(tells({ ...failed, outcome: "failed" }, 4));
    expect(tracker.questions).toHaveLength(1);
  });

  test("a status waits until the Linear session is there", async () => {
    const { tracker, mirror } = mirrorFixture();
    expect(await mirror.deliver(tells({}, 1))).toBe("not_started");
    expect(tracker.sessionUpdates).toEqual([]);
  });

  test("a status replaces no temporary step of the start", async () => {
    const { links, sessions, shown } = fakeLinear("forgotten, its ID taken");
    const { mirror } = mirrorFixture({ sessions });
    await mirror.delegated(delegation);
    await mirror.deliver(event({ kind: "session_started" }, 1));
    const starting = step("Starting on paws-vm-1.", 2);
    for (const entry of [starting, tells({}, 3), starting, tells({}, 3)])
      await mirror.deliver(entry);
    expect(shown()).toEqual([
      ["Picked up this issue.", true],
      ["Starting on paws-vm-1.", true],
    ]);
    expect(links.at(-1)).toMatchObject({ summary: SAYS.line });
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

  test("a step of the start is temporary in Linear, and sending it twice posts it once", async () => {
    const { activities, sessions, shown } = fakeLinear();
    const { mirror } = mirrorFixture({ sessions });
    await mirror.delegated({
      linearSessionId: "linear-session-1",
      issueId: ISSUE.externalId,
      createdAtMs: NOW,
    });
    const events = [
      event({ kind: "thought", body: "Requested an issue VM on boat.", temporary: true }, 1),
      event({ kind: "session_started" }, 2),
      event({ kind: "action", body: "Preparing the repository.", temporary: true }, 3),
      event({ kind: "thought", body: "Reading the issue." }, 4),
      event({ kind: "error", body: "The push was refused.", temporary: true }, 5),
    ];
    for (const entry of [...events, ...events]) await mirror.deliver(entry);
    expect(shown()).toEqual([
      ["Picked up this issue.", true],
      ["Requested an issue VM on boat.", true],
      [undefined, true],
      ["Reading the issue.", false],
      ["The push was refused.", false],
    ]);
    expect(activities[2]?.content).toMatchObject({ parameter: "Preparing the repository." });
  });

  for (const replaced of ["forgotten, its ID taken", "forgotten, its ID free"] as const)
    test(`nothing is posted twice or blocked when a replaced activity is ${replaced}`, async () => {
      const { links, sessions, shown } = fakeLinear(replaced);
      const { mirror } = mirrorFixture({ sessions });
      const events = [
        step("Waiting for an issue VM.", 1),
        step("Requested an issue VM on boat.", 2),
        event({ kind: "session_started" }, 3),
        step("Starting on paws-vm-1.", 4),
        event({ kind: "thought", body: "Reading the issue." }, 5),
        event({ kind: "session_started" }, 6),
      ];
      for (let i = 0; i < 2; i++) {
        await mirror.delegated(delegation);
        for (const entry of events) for (let j = 0; j < 2; j++) await mirror.deliver(entry);
      }
      expect(shown()).toEqual([
        ["Picked up this issue.", true],
        ["Waiting for an issue VM.", true],
        ["Requested an issue VM on boat.", true],
        ["Starting on paws-vm-1.", true],
        ["Reading the issue.", false],
      ]);
      for (const link of links) expect(link).toEqual(PAWS_LINK);
      expect(links.length).toBeGreaterThan(0);
    });

  test("an acknowledgement whose answer was lost holds the start back once, and the link is added", async () => {
    const { fault, links, replaceTemporary, sessions, shown } =
      fakeLinear("forgotten, its ID taken");
    const { mirror } = mirrorFixture({ sessions });
    fault.loseAnswer = true;
    await mirror.delegated(delegation);
    replaceTemporary();
    const started = event({ kind: "session_started" }, 1);
    await expect(mirror.deliver(started)).rejects.toThrow("This ID is taken");
    fault.down = true;
    await expect(mirror.deliver(started)).rejects.toThrow("Linear is down");
    fault.down = false;
    for (let i = 0; i < 2; i++) await mirror.deliver(started);
    expect(links).toEqual([PAWS_LINK, PAWS_LINK]);
    expect(shown()).toEqual([["Picked up this issue.", true]]);
  });

  test("an acknowledgement that Linear never got is sent once Linear answers again", async () => {
    const { fault, links, sessions, shown } = fakeLinear("forgotten, its ID taken");
    const { mirror } = mirrorFixture({ sessions });
    fault.down = true;
    await mirror.delegated(delegation);
    const started = event({ kind: "session_started" }, 1);
    for (let i = 0; i < 3; i++)
      await expect(mirror.deliver(started)).rejects.toThrow("Linear is down");
    fault.down = false;
    await mirror.deliver(started);
    expect(shown()).toEqual([["Picked up this issue.", true]]);
    expect(links).toEqual([PAWS_LINK]);
  });

  test("a step whose answer was lost holds the messages behind it back once", async () => {
    const { fault, replaceTemporary, sessions, shown } = fakeLinear("forgotten, its ID taken");
    const log: string[] = [];
    const { mirror } = mirrorFixture({ sessions, log: (line) => log.push(line) });
    await mirror.delegated(delegation);
    await mirror.deliver(event({ kind: "session_started" }, 1));
    const starting = step("Starting on paws-vm-1.", 2);
    fault.loseAnswer = true;
    await expect(mirror.deliver(starting)).rejects.toThrow("Linear's answer was lost");
    replaceTemporary();
    for (let i = 0; i < 2; i++) await mirror.deliver(starting);
    expect(log).toEqual([expect.stringContaining("paws-session-1:2")]);
    await mirror.deliver(step("Preparing the repository.", 3));
    expect(shown().map(([body]) => body)).toEqual([
      "Picked up this issue.",
      "Starting on paws-vm-1.",
      "Preparing the repository.",
    ]);
  });

  test("a step that failed once is tried again", async () => {
    const { fault, sessions, shown } = fakeLinear("forgotten, its ID taken");
    const { mirror } = mirrorFixture({ sessions });
    await mirror.delegated(delegation);
    const starting = step("Starting on paws-vm-1.", 1);
    await mirror.deliver(event({ kind: "session_started" }, 0));
    fault.down = true;
    await expect(mirror.deliver(starting)).rejects.toThrow("Linear is down");
    fault.down = false;
    for (let i = 0; i < 2; i++) await mirror.deliver(starting);
    expect(shown().map(([body]) => body)).toEqual([
      "Picked up this issue.",
      "Starting on paws-vm-1.",
    ]);
  });

  test("a session acknowledged before the first reply was temporary keeps that reply", async () => {
    const { activities, links, sessions, shown } = fakeLinear("forgotten, its ID taken");
    const { mirror, state } = mirrorFixture({ sessions });
    await mirror.delegated({
      linearSessionId: "linear-session-1",
      issueId: ISSUE.externalId,
      createdAtMs: NOW,
    });
    await state.set("acknowledged:linear-session-1", "Picked up this issue.");
    activities[0]!.ephemeral = false;
    for (let i = 0; i < 2; i++) await mirror.deliver(event({ kind: "session_started" }, 1));
    expect(shown()).toEqual([["Picked up this issue.", false]]);
    expect(links).toEqual([PAWS_LINK, PAWS_LINK]);
  });

  test("a missing account link stays as a message", async () => {
    const { sessions, shown } = fakeLinear();
    const { mirror } = mirrorFixture({ sessions });
    await mirror.postLinkAccount(ISSUE.externalId, "https://paws.example/settings", "agent-1");
    expect(shown()).toEqual([[expect.stringContaining("isn't linked to Paws"), false]]);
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

  function startingWork() {
    let posting: Promise<void> | null = null;
    const state: ProgressPostState = {
      store: db,
      options: {},
      posts: [],
      posting: { get: () => posting, set: (next) => void (posting = next) },
      now,
      flush: async () => {},
      jobCurrentSteps: () => syncSteps(() => true),
    };
    const progress = async (itemId: string, key: string, text: string, temporary?: true) => {
      const activity = activityFromAcpEvent({ type: "progress", text, temporary })!;
      const item = (await getWorkItem(db, itemId))!;
      await postWhileReporting(state, item, "thought", activity.body, key, activity);
    };
    const report = (itemId: string, wait: { wait: string } | null = null) =>
      db.transaction((q) => reportIssueVmPhaseSteps(q, itemId, NOW, wait));
    const requestVm = (itemId: string, at = NOW) =>
      db.transaction((q) =>
        insertIssueVmSteps(q, {
          workspaceId: "ws",
          memberUserId: "user-2",
          itemId,
          provider: "boat",
          now: at,
        }),
      );
    type VmChange = Partial<typeof issueVm.$inferInsert>;
    const change = async (itemId: string, vmId: string, values: VmChange) => {
      await seed(db, (q) => q.orm.update(q.t.issueVm).set(values).where(eq(q.t.issueVm.id, vmId)));
      await report(itemId);
    };
    return { state, progress, report, requestVm, change };
  }

  test("the start of work is one line in Linear until the agent's first message", async () => {
    const { mirror, tracker, send } = await paws();
    const { state, progress, report, requestVm, change } = startingWork();
    await mirror.sync();
    await send(sessionCreated(), "delivery-created");
    const { id } = await linearItem("starting", true);
    await report(id, { wait: "Waiting for an issue VM: 5 of 5 are in use." });
    const vmId = await requestVm(id);
    await report(id);
    await change(id, vmId, { providerVmId: "vm-1" });
    await change(id, vmId, { packagesAt: NOW });
    await change(id, vmId, { tokenMintedAt: NOW });
    await change(id, vmId, { state: "awake", tokenMintedAt: null });
    await seed(db, (q) =>
      q.orm.insert(q.t.runner).values({
        ...{ id: "vm-runner", workspaceId: "ws", ownerUserId: "user-2", name: "paws-vm-1" },
        ...{ isolation: "issue_vm", status: "active", tokenHash: "fixture" },
        ...{ createdAt: NOW, lastSeenAt: NOW },
      }),
    );
    await change(id, vmId, { runnerId: "vm-runner" });
    await beginImplementRun(db, id, NOW);
    await report(id);
    const item = (await getWorkItem(db, id))!;
    await db.transaction((q) => postPreparingSteps(state, q, id, item.currentRunId!, "paws-vm-1"));
    await progress(id, "start", "Starting on paws-vm-1 in pmdroid/paws-app.\n", true);
    await progress(id, "agent", "Found the cause in the sorter.");
    await post(state, item, "response", "The change is ready.", "result");
    for (let i = 0; i < 2; i++) await mirror.deliver();

    const steps = [
      "Waiting for an issue VM: 5 of 5 are in use.",
      "Requested an issue VM on boat.",
      "boat is creating the issue VM.",
      "Installing the repository's packages on the issue VM.",
      "Installing the Paws runner on the issue VM.",
      "Waiting for the issue VM's runner to connect.",
      "The issue VM is online; waiting for the scheduler to start the agent.",
      "The issue VM is ready; starting the agent.",
      "Preparing the checkout and runtimes on paws-vm-1.",
      "Starting on paws-vm-1 in pmdroid/paws-app.",
    ];
    const messages = ["Found the cause in the sorter.", "The change is ready."];
    expect(tracker.progress.map((entry) => [entry.body, entry.ephemeral === true])).toEqual([
      ...["Picked up this issue.", ...steps].map((body) => [body, true]),
      ...messages.map((body) => [body, false]),
    ]);
    const kept = await db.run((q) =>
      sessionActivitySteps(q, { itemId: id, sessionIds: [item.sessionId!] }),
    );
    expect(kept.map((entry) => entry.body)).toEqual([...steps, ...messages]);
  });

  test("a failed VM and a missing sign-in stay, and a second VM is one line again", async () => {
    const { mirror, tracker, send } = await paws();
    const { report, requestVm, change } = startingWork();
    await mirror.sync();
    await send(sessionCreated(), "delivery-created");
    const item = await linearItem("failing");
    const failed = await requestVm(item.id);
    await report(item.id);
    await change(item.id, failed, { state: "failed", failure: "No capacity", deletedAt: NOW });
    await requestVm(item.id, NOW + 1);
    await report(item.id);
    await applyWorkItemEvent(db, item.id, "blocking_question");
    const asker = { itemId: item.id, runId: null, sessionId: item.sessionId };
    await askPg(db, asker, "agent", "Claude is signed out. Sign in again?", { now: NOW });
    await mirror.deliver();
    expect(tracker.progress.map((entry) => [entry.body, entry.ephemeral === true])).toEqual([
      ["Picked up this issue.", true],
      ["Requested an issue VM on boat.", true],
      ["The issue VM failed: No capacity. Paws replaces it.", false],
      ["Requested an issue VM on boat.", true],
    ]);
    expect(tracker.questions).toHaveLength(1);
    expect(tracker.questions[0]).not.toHaveProperty("ephemeral");
  });

  test("a reviewer's start is temporary, and what the reviewer writes is not", async () => {
    const { mirror, orchestrator } = await paws();
    await mirror.sync();
    const item = await linearItem("reviewing");
    const updates = orchestrator["updateHook"](item);
    const origin = (sequence: number) => ({ runId: "run", generation: 1, sequence });
    await updates.post("Starting on paws-vm-1.", origin(1), false, true);
    await updates.post("Live preview is ready.", origin(2), true);
    const events = await db.run((q) => sessionMirrorEventsSteps(q, item.sessionId!));
    expect(
      events.flatMap(({ kind, payload }) => (kind === "session_started" ? [] : [payload])),
    ).toEqual([
      { body: "Starting on paws-vm-1.", temporary: true },
      { body: "Live preview is ready." },
    ]);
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
