import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import {
  commitIssueProviderEventsSteps,
  issueProviderEventKey,
  issueProviderEventSteps,
  updateSettingSteps,
  type Db,
  type IssueProviderEventRecord,
  type Q,
} from "../src/db";
import {
  authorizeWorkspaceMemberByEmail,
  issueWebhookInstance,
  MAX_EVENT_ATTEMPTS,
  type IssueIntake,
  type IssueIntakeHandlers,
  type IssueStartOutcome,
  type IssueStartRequest,
} from "../src/issue-intake";
import {
  createFakeIssueProvider,
  createFakeIssueSource,
  fakeIssueProviderDefinition,
  type FakeIssueProvider,
  type IssueProviderEvent,
  type IssueProviderInstance,
  type IssueSource,
} from "../src/plugins";
import { startServer } from "../src/server";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { waitFor } from "./wait-for";
import { wireSources } from "./wire-sources";

const START = 1_700_000_000_000;

type Calls = {
  sequence: string[];
  start: IssueStartRequest[];
  changed: { instance: string; externalId: string; occurredAtMs: number }[];
  closed: { instance: string; externalId: string; outcome: string; closedAtMs: number }[];
};

let store: { db: Db; close(): Promise<void> };
let clock: number;
let provider: FakeIssueProvider;
let intakes: IssueIntake[];
const now = () => clock;

beforeEach(async () => {
  store = await tempStore();
  clock = START;
  provider = createFakeIssueProvider({ instance: "fake", now });
  intakes = [];
});

afterEach(async () => {
  for (const intake of intakes) await intake.stop();
  await store.close();
});

function instanceOf(entry: FakeIssueProvider, pollIntervalMs?: number): IssueProviderInstance {
  return {
    instance: entry.instance,
    definition: fakeIssueProviderDefinition,
    provider: entry,
    ...(pollIntervalMs === undefined ? {} : { pollIntervalMs }),
  };
}

async function makeIntake(
  options: {
    start?: (request: IssueStartRequest) => Promise<IssueStartOutcome>;
    owner?: string;
    providers?: IssueProviderInstance[];
    issueSources?: IssueSource[];
  } = {},
) {
  const calls: Calls = { sequence: [], start: [], changed: [], closed: [] };
  const handlers: IssueIntakeHandlers = {
    async start(request) {
      calls.start.push(request);
      calls.sequence.push(`start:${request.issue.externalId}`);
      return options.start ? options.start(request) : { kind: "started" };
    },
    async changed(input) {
      calls.sequence.push(`changed:${input.issue.externalId}`);
      calls.changed.push({
        instance: input.instance,
        externalId: input.issue.externalId,
        occurredAtMs: input.occurredAtMs,
      });
    },
    async closed(input) {
      calls.sequence.push(`closed:${input.issue.externalId}`);
      calls.closed.push({
        instance: input.instance,
        externalId: input.issue.externalId,
        outcome: input.outcome,
        closedAtMs: input.closedAtMs,
      });
    },
  };
  const { intake } = await wireSources(store.db, {
    issueProviders: options.providers ?? [instanceOf(provider)],
    issueSources: options.issueSources ?? [createFakeIssueSource({ now })],
    handlers,
    now,
    owner: options.owner,
  });
  intakes.push(intake);
  return { intake, calls };
}

function memberSteps(
  input: { userId: string; email: string; active?: number; revokedAt?: number | null },
  workspaceId = "workspace",
) {
  return function* (q: Q) {
    yield* q.exec(
      q.orm.insert(q.t.workspaceUser).values({
        id: input.userId,
        linearUserId: `linear-${input.userId}`,
        name: input.userId,
        email: input.email,
      }),
    );
    yield* q.exec(
      q.orm.insert(q.t.workspaceMember).values({
        workspaceId,
        userId: input.userId,
        role: "member",
        source: "manual",
        active: input.active ?? 1,
        checkedAt: START,
        revokedAt: input.revokedAt ?? null,
      }),
    );
  };
}

async function seedWorkspace() {
  await seed(store.db, (q) =>
    q.orm
      .insert(q.t.workspace)
      .values({ id: "workspace", linearOrganizationId: "org", name: "Workspace", createdAt: 1 }),
  );
  await store.db.transaction(memberSteps({ userId: "member-1", email: "Member@Example.test" }));
  provider.users.set("actor-1", { id: "actor-1", name: "Member", email: "member@example.TEST" });
}

function storedEvents(): Promise<IssueProviderEventRecord[]> {
  return store.db.run(function* (q) {
    const rows = yield* q.all(
      q.orm.select({ dedupeKey: q.t.issueProviderEvent.dedupeKey }).from(q.t.issueProviderEvent),
    );
    const records: IssueProviderEventRecord[] = [];
    for (const row of rows) {
      const record = yield* issueProviderEventSteps(q, row.dedupeKey);
      if (record) records.push(record);
    }
    return records;
  });
}

function storedEvent(eventId: string, instance = "fake") {
  return store.db.run((q) => issueProviderEventSteps(q, issueProviderEventKey(instance, eventId)));
}

describe("issue intake webhooks", () => {
  test("a signed delivery returns 200 and starts the work once with the issue, brief, blockers and owner", async () => {
    await seedWorkspace();
    provider.addIssue({ externalId: "iss-1", key: "FAKE-1", title: "Do it", description: "Body" });
    provider.blockers.set("iss-1", ["iss-0"]);
    const { intake, calls } = await makeIntake();
    const event = provider.record({
      externalId: "iss-1",
      event: "start_requested",
      actorId: "actor-1",
    });
    const response = await intake.handleWebhook("fake", provider.deliver([event]).request);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, events: 1, added: 1 });
    await intake.drain();

    expect(calls.start).toHaveLength(1);
    const request = calls.start[0]!;
    expect(request.instance).toBe("fake");
    expect(request.eventKey).toBe(issueProviderEventKey("fake", event.eventId));
    expect(request.issue).toEqual({
      provider: "fake-issues",
      externalId: "iss-1",
      key: "FAKE-1",
      url: "https://issues.example.test/FAKE-1",
    });
    expect(request.brief).toEqual({
      externalId: "iss-1",
      key: "FAKE-1",
      title: "Do it",
      description: "Body",
      url: "https://issues.example.test/FAKE-1",
    });
    expect(request.blockedBy).toEqual([{ externalId: "iss-0", hold: null }]);
    expect(request.projectLead).toBeNull();
    expect(request.owner).toEqual({ workspaceId: "workspace", userId: "member-1" });
    expect(request.actor).toEqual({
      id: "actor-1",
      name: "Member",
      email: "member@example.TEST",
    });

    const record = await storedEvent(event.eventId);
    expect(record?.outcome).toBe("handled");
    expect(record?.source).toBe("webhook");
    expect(record?.deliveryId).toMatch(/^delivery-/);
  });

  test("an unknown instance gets 404", async () => {
    const { intake } = await makeIntake();
    const response = await intake.handleWebhook("other", provider.deliver([]).request);
    expect(response.status).toBe(404);
  });

  test("a disconnected provider gets 503 and nothing is stored", async () => {
    provider.connected = { connected: false, reason: "token revoked" };
    const { intake } = await makeIntake();
    const event = provider.record({ externalId: "iss-1", event: "issue_changed" });
    const response = await intake.handleWebhook("fake", provider.deliver([event]).request);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      ok: false,
      reason: "not_connected",
      detail: "token revoked",
    });
    expect(await storedEvents()).toEqual([]);
  });

  test("a bad signature gets 401 and nothing is stored", async () => {
    const { intake, calls } = await makeIntake();
    const event = provider.record({ externalId: "iss-1", event: "issue_changed" });
    const { raw } = provider.deliver([event]);
    const response = await intake.handleWebhook(
      "fake",
      new Request("http://paws.test/webhooks/issues/fake", {
        method: "POST",
        headers: { ...raw.headers, "x-fake-signature": "0".repeat(64) },
        body: raw.body,
      }),
    );
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ ok: false, reason: "bad_signature" });
    await intake.drain();
    expect(await storedEvents()).toEqual([]);
    expect(calls.changed).toEqual([]);
  });

  test("a missing signature gets 401 and an unparsable body gets 400", async () => {
    const { intake } = await makeIntake();
    const unsigned = await intake.handleWebhook(
      "fake",
      new Request("http://paws.test/webhooks/issues/fake", { method: "POST", body: "{}" }),
    );
    expect(unsigned.status).toBe(401);
    expect(await unsigned.json()).toEqual({ ok: false, reason: "missing_signature" });

    const body = "not json";
    const signature = createHmac("sha256", provider.secret).update(body).digest("hex");
    const malformed = await intake.handleWebhook(
      "fake",
      new Request("http://paws.test/webhooks/issues/fake", {
        method: "POST",
        headers: { "x-fake-signature": signature },
        body,
      }),
    );
    expect(malformed.status).toBe(400);
    expect(await storedEvents()).toEqual([]);
  });

  test("a stale delivery gets 401 and nothing is stored", async () => {
    const { intake } = await makeIntake();
    const event = provider.record({ externalId: "iss-1", event: "issue_changed" });
    const response = await intake.handleWebhook(
      "fake",
      provider.deliver([event], { at: clock - 5 * 60_000 }).request,
    );
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ ok: false, reason: "stale" });
    expect(await storedEvents()).toEqual([]);
  });

  test("a provider that throws while verifying gets 500 and nothing is stored", async () => {
    provider.failures.set("webhook", [new Error("boom")]);
    const { intake } = await makeIntake();
    const event = provider.record({ externalId: "iss-1", event: "issue_changed" });
    const response = await intake.handleWebhook("fake", provider.deliver([event]).request);
    expect(response.status).toBe(500);
    expect(await storedEvents()).toEqual([]);
  });

  test("malformed events in a signed delivery are dropped", async () => {
    const { intake, calls } = await makeIntake();
    const good = provider.record({ externalId: "iss-1", event: "issue_changed" });
    const bad = { ...good, eventId: "evt-bad", externalId: "" };
    const response = await intake.handleWebhook("fake", provider.deliver([good, bad]).request);
    expect(await response.json()).toEqual({ ok: true, events: 2, added: 1 });
    await intake.drain();
    expect((await storedEvents()).map((record) => record.eventId)).toEqual([good.eventId]);
    expect(calls.changed).toHaveLength(1);
  });
});

describe("issue intake de-duplication and order", () => {
  test("a redelivery and the same event arriving by poll are handled once", async () => {
    await seedWorkspace();
    provider.addIssue({ externalId: "iss-1", key: "FAKE-1", title: "Do it" });
    const { intake, calls } = await makeIntake();
    const event = provider.record({
      externalId: "iss-1",
      event: "start_requested",
      actorId: "actor-1",
    });
    const first = await intake.handleWebhook(
      "fake",
      provider.deliver([event], { deliveryId: "d-1" }).request,
    );
    expect(await first.json()).toEqual({ ok: true, events: 1, added: 1 });
    await intake.drain();
    const again = await intake.handleWebhook(
      "fake",
      provider.deliver([event], { deliveryId: "d-2" }).request,
    );
    expect(await again.json()).toEqual({ ok: true, events: 1, added: 0 });
    expect(await intake.pollOnce("fake")).toBe(0);
    await intake.drain();

    expect(calls.start).toHaveLength(1);
    const records = await storedEvents();
    expect(records).toHaveLength(1);
    expect(records[0]!.deliveryId).toBe("d-1");
    expect(records[0]!.source).toBe("webhook");
  });

  test("a poll stores what webhooks missed and moves its cursor past it", async () => {
    await seedWorkspace();
    provider.addIssue({ externalId: "iss-1", key: "FAKE-1", title: "Do it" });
    const { intake, calls } = await makeIntake();
    provider.record({ externalId: "iss-1", event: "start_requested", actorId: "actor-1" });
    expect(await intake.pollOnce("fake")).toBe(1);
    await intake.drain();
    expect(calls.start).toHaveLength(1);
    expect((await storedEvents())[0]!.source).toBe("poll");

    provider.record({ externalId: "iss-1", event: "issue_changed" });
    expect(await intake.pollOnce("fake")).toBe(1);
    expect(await intake.pollOnce("fake")).toBe(0);
    await intake.drain();
    expect(calls.changed).toHaveLength(1);
    expect(calls.start).toHaveLength(1);
  });

  test("a poll of a disconnected provider stores nothing", async () => {
    const { intake } = await makeIntake();
    provider.record({ externalId: "iss-1", event: "issue_changed" });
    provider.connected = { connected: false, reason: "off" };
    expect(await intake.pollOnce("fake")).toBe(0);
    expect(await storedEvents()).toEqual([]);
    await expect(intake.pollOnce("missing")).rejects.toThrow("Unknown issue provider instance");
  });

  test("two events of one issue stored together are handled oldest first", async () => {
    await seedWorkspace();
    provider.addIssue({ externalId: "iss-1", key: "FAKE-1", title: "Do it" });
    const { intake, calls } = await makeIntake();
    // Why: The newer event is recorded first, so it has the lower event id, and the delivery lists it first; the stored order alone would pick it.
    const newer = provider.record({
      externalId: "iss-1",
      event: "issue_closed",
      outcome: "cancelled",
      occurredAtMs: START - 1_000,
    });
    const older = provider.record({
      externalId: "iss-1",
      event: "start_requested",
      actorId: "actor-1",
      occurredAtMs: START - 2_000,
    });
    await intake.handleWebhook("fake", provider.deliver([newer, older]).request);
    await intake.drain();
    expect(calls.sequence).toEqual(["start:iss-1", "closed:iss-1"]);
    expect(calls.closed).toEqual([
      { instance: "fake", externalId: "iss-1", outcome: "cancelled", closedAtMs: START - 1_000 },
    ]);
  });

  test("a second worker doesn't take an issue's next event while its first is being handled", async () => {
    await seedWorkspace();
    provider.addIssue({ externalId: "iss-1", key: "FAKE-1", title: "One" });
    provider.addIssue({ externalId: "iss-2", key: "FAKE-2", title: "Two" });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const blocked = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let active = 0;
    let most = 0;
    const handled: string[] = [];
    const first = await makeIntake({
      owner: "worker-a",
      async start(request) {
        active += 1;
        most = Math.max(most, active);
        entered();
        await gate;
        handled.push(`a:${request.issue.externalId}`);
        active -= 1;
        return { kind: "started" };
      },
    });
    const second = await makeIntake({
      owner: "worker-b",
      async start(request) {
        handled.push(`b:${request.issue.externalId}`);
        return { kind: "started" };
      },
    });
    provider.record({
      externalId: "iss-1",
      event: "start_requested",
      actorId: "actor-1",
      occurredAtMs: START - 3_000,
    });
    provider.record({ externalId: "iss-1", event: "issue_changed", occurredAtMs: START - 2_000 });
    expect(await first.intake.pollOnce("fake")).toBe(2);

    const draining = first.intake.drain();
    await blocked;
    await second.intake.drain();
    expect(second.calls.changed).toEqual([]);
    expect(handled).toEqual([]);

    provider.record({
      externalId: "iss-2",
      event: "start_requested",
      actorId: "actor-1",
      occurredAtMs: START - 1_000,
    });
    expect(await second.intake.pollOnce("fake")).toBe(1);
    await second.intake.drain();
    expect(handled).toEqual(["b:iss-2"]);
    expect(second.calls.changed).toEqual([]);

    release();
    await draining;
    expect(handled).toEqual(["b:iss-2", "a:iss-1"]);
    expect(first.calls.changed).toEqual([
      { instance: "fake", externalId: "iss-1", occurredAtMs: START - 2_000 },
    ]);
    expect(most).toBe(1);
    expect((await storedEvents()).every((record) => record.outcome === "handled")).toBe(true);
  });

  test("an event older than a handled close of the same issue is settled as stale", async () => {
    await seedWorkspace();
    provider.addIssue({ externalId: "iss-1", key: "FAKE-1", title: "Do it" });
    const { intake, calls } = await makeIntake();
    const late = provider.record({
      externalId: "iss-1",
      event: "start_requested",
      actorId: "actor-1",
      occurredAtMs: START - 5_000,
    });
    const closed = provider.record({
      externalId: "iss-1",
      event: "issue_closed",
      occurredAtMs: START - 1_000,
    });
    await intake.handleWebhook("fake", provider.deliver([closed]).request);
    await intake.drain();
    expect(calls.closed).toHaveLength(1);
    await intake.handleWebhook("fake", provider.deliver([late]).request);
    await intake.drain();
    expect(calls.start).toEqual([]);
    expect((await storedEvent(late.eventId))?.outcome).toBe("stale");
  });

  test("a later edit doesn't make an earlier start request stale", async () => {
    await seedWorkspace();
    provider.addIssue({ externalId: "iss-1", key: "FAKE-1", title: "Do it" });
    const { intake, calls } = await makeIntake();
    const late = provider.record({
      externalId: "iss-1",
      event: "start_requested",
      actorId: "actor-1",
      occurredAtMs: START - 5_000,
    });
    const changed = provider.record({
      externalId: "iss-1",
      event: "issue_changed",
      occurredAtMs: START - 1_000,
    });
    await intake.handleWebhook("fake", provider.deliver([changed]).request);
    await intake.drain();
    expect(calls.changed).toHaveLength(1);
    await intake.handleWebhook("fake", provider.deliver([late]).request);
    await intake.drain();
    expect(calls.start).toHaveLength(1);
    expect((await storedEvent(late.eventId))?.outcome).toBe("handled");
  });

  test("a failed status update after a start doesn't start the work again", async () => {
    await seedWorkspace();
    provider.addIssue({ externalId: "iss-1", key: "FAKE-1", title: "Do it" });
    const { intake, calls } = await makeIntake();
    provider.failures.set("setStatus", [new Error("status down")]);
    const event = provider.record({
      externalId: "iss-1",
      event: "start_requested",
      actorId: "actor-1",
    });
    await intake.handleWebhook("fake", provider.deliver([event]).request);
    await intake.drain();
    expect(calls.start).toHaveLength(1);
    expect((await storedEvent(event.eventId))?.outcome).toBe("handled");
  });
});

describe("issue intake authorisation", () => {
  async function refusal(eventId: string) {
    const record = await storedEvent(eventId);
    expect(record?.outcome).toBe("refused");
    return record?.lastError;
  }

  async function unnamedStart() {
    await seedWorkspace();
    provider.addIssue({ externalId: "iss-1", key: "FAKE-1", title: "Do it" });
    const made = await makeIntake();
    const event = provider.record({ externalId: "iss-1", event: "start_requested" });
    const send = async (events: IssueProviderEvent[]) => {
      await made.intake.handleWebhook("fake", provider.deliver(events).request);
      await made.intake.drain();
    };
    return { ...made, event, named: { ...event, actor: { id: "actor-1" } }, send };
  }

  test("a start with no actor waits a day for one and is then refused", async () => {
    const { intake, calls, event, send } = await unnamedStart();
    await send([event]);
    clock += 24 * 60 * 60_000 - 1;
    await intake.drain();
    expect((await storedEvent(event.eventId))?.outcome).toBeNull();
    clock += 1;
    await intake.drain();
    expect(calls.start).toEqual([]);
    expect(await refusal(event.eventId)).toBe("the source named no actor");
    expect(provider.statuses).toEqual([]);
  });

  test("an event that names the actor completes a waiting start, in either order", async () => {
    const { calls, event, named, send } = await unnamedStart();
    await send([event]);
    expect(calls.start).toEqual([]);
    await send([named]);
    expect(calls.start.map((start) => start.owner.userId)).toEqual(["member-1"]);
    await send([event]);
    await send([named]);
    expect(calls.start).toHaveLength(1);
  });

  test("one delivery with both events, or two at once, starts the work once", async () => {
    const { intake, calls, event, named, send } = await unnamedStart();
    await Promise.all([send([event, named]), send([event]), send([named])]);
    await intake.drain();
    expect(calls.start).toHaveLength(1);
  });

  const startOf = (instance: string, externalId = "iss-1") => ({
    ...{ instance, externalId, eventId: "start", key: "FAKE-1", event: "start_requested" as const },
    ...{ actorId: "actor-1", closeOutcome: null, occurredAtMs: START },
  });
  const commit = (events: Parameters<typeof commitIssueProviderEventsSteps>[1]) =>
    store.db.transaction((q) =>
      commitIssueProviderEventsSteps(q, events, {
        ...{ source: "webhook", deliveryId: null, now: START },
      }),
    );
  const connect = (instance: string, source: string, state: "connected" | "disconnected") =>
    seed(store.db, (q) =>
      q.orm.insert(q.t.issueSourceInstall).values({
        ...{ id: instance, workspaceId: "workspace", source, instance, state },
        ...{ accountId: "account", accountName: "Account", createdAt: START, updatedAt: START },
      }),
    );

  test("a start waits while its connected source has no plugin, and goes on once it runs again", async () => {
    await seedWorkspace();
    provider.addIssue({ externalId: "iss-1", key: "FAKE-1", title: "Do it" });
    const github = `github-issues-${"a".repeat(32)}`;
    await connect("fake", fakeIssueProviderDefinition.name, "connected");
    await connect("github-issues-plus", "github-issues-plus", "connected");
    await connect("gone", "gone", "disconnected");
    await seed(store.db, (q) =>
      q.orm
        .insert(q.t.workspaceGithubConnection)
        .values({ workspaceId: "workspace", repositories: '["acme/web"]' }),
    );
    const repositories = (names: string[]) =>
      store.db.transaction((q) =>
        updateSettingSteps(
          q,
          "github-issues.v2:workspace",
          () => JSON.stringify(names.map((repository) => ({ repository }))),
          START,
        ),
      );
    await repositories(["acme/web"]);
    const waits = ["fake", "github-issues-plus", github];
    await commit([...waits, "gone"].map((instance) => startOf(instance)));
    const without = await makeIntake({ providers: [], issueSources: [] });
    for (let times = 0; times < MAX_EVENT_ATTEMPTS + 1; times++) {
      await without.intake.drain();
      clock += 60_000;
    }
    for (const instance of waits)
      expect(await storedEvent("start", instance)).toMatchObject({ outcome: null, attempts: 0 });
    expect((await storedEvent("start", "gone"))?.outcome).toBe("refused");
    await repositories([]);
    await without.intake.drain();
    expect((await storedEvent("start", github))?.outcome).toBe("refused");
    await without.intake.stop();
    clock += 60_000;
    const { intake, calls } = await makeIntake();
    await intake.drain();
    expect(calls.start.map(({ issue }) => issue.externalId)).toEqual(["iss-1"]);
    expect((await storedEvent("start"))?.outcome).toBe("handled");
  });

  test("a start waits for a connected source that isn't registered yet or can't be activated", async () => {
    await seedWorkspace();
    const source = createFakeIssueSource({ now });
    const { name } = source.definition;
    await connect(name, name, "connected");
    await commit([startOf(name)]);
    const broken = {
      ...source,
      provider: () => {
        throw new Error("The tracker's site changed.");
      },
    };
    const { issueSources: host, intake } = await wireSources(store.db, {
      ...{ issueSources: [broken], now },
    });
    await intake.drain();
    expect(await storedEvent("start", name)).toMatchObject({ outcome: null, attempts: 0 });
    clock += 60_000;
    await host?.start();
    await intake.drain();
    expect(await storedEvent("start", name)).toMatchObject({ outcome: null, attempts: 0 });
    await intake.stop();
  });

  test("events that arrive during a wait keep their order", async () => {
    await seedWorkspace();
    provider.addIssue({ externalId: "iss-1", key: "FAKE-1", title: "Do it" });
    await connect("fake", fakeIssueProviderDefinition.name, "connected");
    await commit([startOf("fake")]);
    const without = await makeIntake({ providers: [], issueSources: [] });
    await without.intake.drain();
    await without.intake.stop();
    const { intake, calls } = await makeIntake();
    const change = { eventId: "change", event: "issue_changed" as const, actorId: null };
    await commit([{ ...startOf("fake"), ...change, occurredAtMs: START + 1 }]);
    await intake.drain();
    expect(await storedEvent("change")).toMatchObject({ outcome: null, attempts: 0 });
    clock += 60_000;
    await intake.drain();
    expect([calls.start.length, calls.changed.length]).toEqual([1, 1]);
  });

  test("events left when Paws stops stay stored", async () => {
    await seedWorkspace();
    const ids = ["iss-1", "iss-2", "iss-3"];
    for (const id of ids) provider.addIssue({ externalId: id, key: id, title: id });
    await commit(ids.map((id) => ({ ...startOf("fake", id), eventId: id })));
    let stopping: Promise<void> | undefined;
    const first = await makeIntake({
      start: async () => {
        first.intake.unregister("fake");
        stopping = first.intake.stop();
        return { kind: "started" };
      },
    });
    await first.intake.drain();
    await stopping;
    expect(first.calls.start).toHaveLength(1);
    const second = await makeIntake();
    await second.intake.drain();
    expect(second.calls.start).toHaveLength(2);
  });

  test("a waiting start survives a restart and holds up no later event of its issue", async () => {
    const { intake, calls, event, named, send } = await unnamedStart();
    await send([event]);
    await send([provider.record({ externalId: "iss-1", event: "issue_changed" })]);
    expect(calls.changed).toHaveLength(1);
    await intake.stop();
    const second = await makeIntake();
    await second.intake.handleWebhook("fake", provider.deliver([named]).request);
    await second.intake.drain();
    expect(second.calls.start).toHaveLength(1);
  });

  test("a start by a person the source doesn't know is refused", async () => {
    await seedWorkspace();
    provider.addIssue({ externalId: "iss-1", key: "FAKE-1", title: "Do it" });
    const { intake, calls } = await makeIntake();
    const event = provider.record({
      externalId: "iss-1",
      event: "start_requested",
      actorId: "nobody",
    });
    await intake.handleWebhook("fake", provider.deliver([event]).request);
    await intake.drain();
    expect(calls.start).toEqual([]);
    expect(await refusal(event.eventId)).toBe("the source doesn't know the actor");
  });

  test("a start by someone who isn't an invited, active member is refused", async () => {
    await seedWorkspace();
    await store.db.transaction(
      memberSteps({ userId: "revoked", email: "revoked@example.test", revokedAt: START }),
    );
    await store.db.transaction(
      memberSteps({ userId: "inactive", email: "inactive@example.test", active: 0 }),
    );
    provider.users.set("stranger", { id: "stranger", name: "S", email: "stranger@example.test" });
    provider.users.set("revoked", { id: "revoked", name: "R", email: "revoked@example.test" });
    provider.users.set("inactive", { id: "inactive", name: "I", email: "inactive@example.test" });
    provider.users.set("no-email", { id: "no-email", name: "N", email: null });
    provider.users.set("blank", { id: "blank", name: "B", email: "   " });
    const ids = ["stranger", "revoked", "inactive", "no-email", "blank"];
    ids.forEach((id, index) =>
      provider.addIssue({ externalId: `iss-${index}`, key: `FAKE-${index}`, title: id }),
    );
    const { intake, calls } = await makeIntake();
    const events = ids.map((id, index) =>
      provider.record({ externalId: `iss-${index}`, event: "start_requested", actorId: id }),
    );
    await intake.handleWebhook("fake", provider.deliver(events).request);
    await intake.drain();
    expect(calls.start).toEqual([]);
    for (const event of events)
      expect(await refusal(event.eventId)).toBe("the actor isn't an invited workspace member");
  });

  test("authorizeWorkspaceMemberByEmail matches active members by lower-cased, trimmed email", async () => {
    await seedWorkspace();
    const authorize = authorizeWorkspaceMemberByEmail(store.db);
    const context = { instance: "fake", event: "start_requested" as const };
    expect(
      await authorize({ id: "a", name: null, email: "  MEMBER@example.test " }, context),
    ).toEqual({ workspaceId: "workspace", userId: "member-1" });
    expect(await authorize({ id: "a", name: null, email: "other@example.test" }, context)).toBe(
      null,
    );
    expect(await authorize({ id: "a", name: null, email: null }, context)).toBe(null);
  });

  test("a start whose issue can't be read is refused", async () => {
    await seedWorkspace();
    const { intake, calls } = await makeIntake();
    const event = provider.record({
      externalId: "missing",
      event: "start_requested",
      actorId: "actor-1",
    });
    await intake.handleWebhook("fake", provider.deliver([event]).request);
    await intake.drain();
    expect(calls.start).toEqual([]);
    expect(await refusal(event.eventId)).toBe("the issue can't be read");
  });

  test("a start that arrives while the provider is disconnected is refused", async () => {
    await seedWorkspace();
    provider.addIssue({ externalId: "iss-1", key: "FAKE-1", title: "Do it" });
    const { intake, calls } = await makeIntake();
    const event = provider.record({
      externalId: "iss-1",
      event: "start_requested",
      actorId: "actor-1",
    });
    await intake.handleWebhook("fake", provider.deliver([event]).request);
    provider.connected = { connected: false, reason: "gone" };
    await intake.drain();
    expect(calls.start).toEqual([]);
    expect(await refusal(event.eventId)).toBe("not connected");
  });

  test("a start the handler refuses is settled as refused and the provider isn't touched", async () => {
    await seedWorkspace();
    provider.addIssue({ externalId: "iss-1", key: "FAKE-1", title: "Do it" });
    const { intake, calls } = await makeIntake({
      start: async () => ({ kind: "refused", reason: "no repository" }),
    });
    const event = provider.record({
      externalId: "iss-1",
      event: "start_requested",
      actorId: "actor-1",
    });
    await intake.handleWebhook("fake", provider.deliver([event]).request);
    await intake.drain();
    expect(calls.start).toHaveLength(1);
    expect(await refusal(event.eventId)).toBe("no repository");
    expect(provider.statuses).toEqual([]);
    expect(provider.sessionLinks).toEqual([]);
  });

  test("a start that waits for a yes puts its link on the issue, and counts also when that fails", async () => {
    await seedWorkspace();
    const url = "https://paws.example/issues/item-1";
    const { intake, calls } = await makeIntake({ start: async () => ({ kind: "waits", url }) });
    const hand = async (externalId: string) => {
      provider.addIssue({ externalId, key: externalId.toUpperCase(), title: "Do it" });
      const event = provider.record({ externalId, event: "start_requested", actorId: "actor-1" });
      await intake.handleWebhook("fake", provider.deliver([event]).request);
      await intake.drain();
      return (await storedEvent(event.eventId))?.outcome;
    };
    expect(await hand("iss-1")).toBe("handled");
    const link = { externalId: "iss-1", url, title: "This waits for a yes in Paws." };
    expect(provider.sessionLinks).toEqual([link]);
    provider.failures.set("postSessionLink", [new Error("The tracker is down.")]);
    expect(await hand("iss-2")).toBe("handled");
    expect(provider.sessionLinks).toEqual([link]);
    expect(calls.start).toHaveLength(2);
  });

  test("a refusal that the issue has to say goes there once for each reason, and stays a refusal when that fails", async () => {
    await seedWorkspace();
    provider.addIssue({ externalId: "iss-1", key: "FAKE-1", title: "Do it" });
    const url = "https://paws.example/dashboard/workflows";
    let reason = "Two flows fit.";
    const { intake } = await makeIntake({ start: async () => ({ kind: "refused", reason, url }) });
    const hand = async () => {
      const event = provider.record({
        ...{ externalId: "iss-1", event: "start_requested", actorId: "actor-1" },
      });
      await intake.handleWebhook("fake", provider.deliver([event]).request);
      await intake.drain();
      return refusal(event.eventId);
    };
    expect(await hand()).toBe(reason);
    reason = "A flow is wrong.";
    expect(await hand()).toBe(reason);
    expect(provider.sessionLinks.map(({ title }) => title)).toEqual(["Two flows fit.", reason]);
    expect(new Set(provider.sessionLinks.map((link) => link.url)).size).toBe(2);
    expect(provider.sessionLinks.every((link) => link.url.startsWith(`${url}#`))).toBe(true);
    provider.failures.set("postSessionLink", [new Error("The tracker is down.")]);
    expect(await hand()).toBe(reason);
    expect(provider.sessionLinks).toHaveLength(2);
    expect(provider.statuses).toEqual([]);
  });
});

describe("issue intake outcomes", () => {
  test("a handler that throws is retried after its back-off and succeeds", async () => {
    await seedWorkspace();
    provider.addIssue({ externalId: "iss-1", key: "FAKE-1", title: "Do it" });
    let failing = true;
    const { intake, calls } = await makeIntake({
      async start() {
        if (failing) throw new Error("not yet");
        return { kind: "started" };
      },
    });
    const event = provider.record({
      externalId: "iss-1",
      event: "start_requested",
      actorId: "actor-1",
    });
    await intake.handleWebhook("fake", provider.deliver([event]).request);
    await intake.drain();
    expect(calls.start).toHaveLength(1);
    let record = await storedEvent(event.eventId);
    expect(record?.outcome).toBe(null);
    expect(record?.attempts).toBe(1);
    expect(record?.lastError).toBe("not yet");

    // Invariant: Before the back-off ends nothing is tried.
    clock += 29_999;
    await intake.drain();
    expect(calls.start).toHaveLength(1);

    failing = false;
    clock += 1;
    await intake.drain();
    expect(calls.start).toHaveLength(2);
    record = await storedEvent(event.eventId);
    expect(record?.outcome).toBe("handled");
  });

  test("a provider call that throws during a start is retried too", async () => {
    await seedWorkspace();
    provider.addIssue({ externalId: "iss-1", key: "FAKE-1", title: "Do it" });
    provider.failures.set("load", [new Error("source down")]);
    const { intake, calls } = await makeIntake();
    const event = provider.record({
      externalId: "iss-1",
      event: "start_requested",
      actorId: "actor-1",
    });
    await intake.handleWebhook("fake", provider.deliver([event]).request);
    await intake.drain();
    expect(calls.start).toEqual([]);
    expect((await storedEvent(event.eventId))?.lastError).toBe("source down");
    clock += 30_000;
    await intake.drain();
    expect(calls.start).toHaveLength(1);
    expect((await storedEvent(event.eventId))?.outcome).toBe("handled");
  });

  test(`a handler that keeps throwing settles as failed after ${MAX_EVENT_ATTEMPTS} attempts`, async () => {
    await seedWorkspace();
    provider.addIssue({ externalId: "iss-1", key: "FAKE-1", title: "Do it" });
    const { intake, calls } = await makeIntake({
      async start() {
        throw new Error("always");
      },
    });
    const event = provider.record({
      externalId: "iss-1",
      event: "start_requested",
      actorId: "actor-1",
    });
    await intake.handleWebhook("fake", provider.deliver([event]).request);
    await intake.drain();
    for (let attempt = 1; attempt < MAX_EVENT_ATTEMPTS; attempt += 1) {
      expect(calls.start).toHaveLength(attempt);
      const record = await storedEvent(event.eventId);
      expect(record?.attempts).toBe(attempt);
      expect(record?.outcome).toBe(null);
      clock += 30_000 * 2 ** (attempt - 1);
      await intake.drain();
    }
    expect(calls.start).toHaveLength(MAX_EVENT_ATTEMPTS);
    const record = await storedEvent(event.eventId);
    expect(record?.outcome).toBe("failed");
    expect(record?.attempts).toBe(MAX_EVENT_ATTEMPTS);
    expect(record?.lastError).toBe("always");

    clock += 24 * 60 * 60_000;
    await intake.drain();
    expect(calls.start).toHaveLength(MAX_EVENT_ATTEMPTS);
    expect(provider.statuses).toEqual([]);
  });

  test("issue_changed and issue_closed go to the changed and closed handlers", async () => {
    provider.addIssue({ externalId: "iss-1", key: "FAKE-1", title: "Do it" });
    provider.addIssue({ externalId: "iss-2", key: "FAKE-2", title: "Other" });
    const { intake, calls } = await makeIntake();
    const changed = provider.record({
      externalId: "iss-1",
      event: "issue_changed",
      occurredAtMs: START - 3_000,
    });
    const closed = provider.record({
      externalId: "iss-1",
      event: "issue_closed",
      outcome: "cancelled",
      occurredAtMs: START - 2_000,
    });
    const done = provider.record({
      externalId: "iss-2",
      event: "issue_closed",
      occurredAtMs: START - 1_000,
    });
    await intake.handleWebhook("fake", provider.deliver([changed, closed, done]).request);
    await intake.drain();
    expect(calls.start).toEqual([]);
    expect(calls.changed).toEqual([
      { instance: "fake", externalId: "iss-1", occurredAtMs: START - 3_000 },
    ]);
    expect(calls.closed).toEqual([
      { instance: "fake", externalId: "iss-1", outcome: "cancelled", closedAtMs: START - 2_000 },
      { instance: "fake", externalId: "iss-2", outcome: "completed", closedAtMs: START - 1_000 },
    ]);
    expect((await storedEvents()).every((record) => record.outcome === "handled")).toBe(true);
  });
});

describe("issue intake setup", () => {
  test("instances must have valid, unique names and be issue providers", async () => {
    const db = store.db;
    await expect(
      wireSources(db, {
        issueProviders: [instanceOf(createFakeIssueProvider({ instance: "Bad_Name" }))],
      }),
    ).rejects.toThrow("invalid name");
    await expect(
      wireSources(db, {
        issueProviders: [
          instanceOf(provider),
          instanceOf(createFakeIssueProvider({ instance: "fake" })),
        ],
      }),
    ).rejects.toThrow("Duplicate issue provider instance");
    await expect(
      wireSources(db, {
        issueProviders: [
          {
            instance: "fake",
            definition: {
              ...fakeIssueProviderDefinition,
              kind: "vm-provider",
            } as unknown as IssueProviderInstance["definition"],
            provider,
          },
        ],
      }),
    ).rejects.toThrow("is not an issue provider");
    const { intake } = await wireSources(db, {
      issueProviders: [
        instanceOf(provider),
        instanceOf(createFakeIssueProvider({ instance: "two" })),
      ],
    });
    expect(intake.instances()).toEqual(["fake", "two"]);
    expect(intake.provider("fake")).toBe(provider);
    expect(intake.provider("none")).toBeUndefined();
  });

  test("issueWebhookInstance reads the instance from the webhook path", () => {
    expect(issueWebhookInstance("/webhooks/issues/fake")).toBe("fake");
    expect(issueWebhookInstance("/webhooks/issues/github-issues-2")).toBe("github-issues-2");
    expect(issueWebhookInstance("/webhooks/issues/")).toBe(null);
    expect(issueWebhookInstance("/webhooks/issues/Bad_Name")).toBe(null);
    expect(issueWebhookInstance("/webhooks/issues/a/b")).toBe(null);
    expect(issueWebhookInstance("/webhooks/linear")).toBe(null);
  });

  test("start() polls each instance and hands what it finds to core", async () => {
    const { intake, calls } = await makeIntake({ providers: [instanceOf(provider, 60_000)] });
    provider.record({ externalId: "iss-1", event: "issue_changed" });
    intake.start();
    await waitFor(() => calls.changed.length === 1, { what: "the polled event to be handled" });
    await intake.stop();
    expect((await storedEvents())[0]!.source).toBe("poll");
  });
});

describe("issue intake route", () => {
  test("POST /webhooks/issues/<instance> reaches the intake even with other webhooks off", async () => {
    await seedWorkspace();
    provider.addIssue({ externalId: "iss-1", key: "FAKE-1", title: "Do it" });
    const { intake, calls } = await makeIntake();
    const server = startServer({
      hostname: "127.0.0.1",
      port: 0,
      webhooks: false,
      issueIntake: intake,
    });
    try {
      const base = `http://127.0.0.1:${server.port}`;
      const send = (path: string, raw: { headers: Record<string, string>; body: Uint8Array }) =>
        fetch(`${base}${path}`, { method: "POST", headers: raw.headers, body: raw.body });
      const event = provider.record({
        externalId: "iss-1",
        event: "start_requested",
        actorId: "actor-1",
      });
      const { raw } = provider.deliver([event]);

      const accepted = await send("/webhooks/issues/fake", raw);
      expect(accepted.status).toBe(200);
      expect(await accepted.json()).toEqual({ ok: true, events: 1, added: 1 });
      await intake.drain();
      expect(calls.start).toHaveLength(1);

      expect((await send("/webhooks/issues/other", raw)).status).toBe(404);
      expect((await send("/webhooks/issues/Bad_Name", raw)).status).toBe(404);
      const forged = await send("/webhooks/issues/fake", {
        headers: { ...raw.headers, "x-fake-signature": "f".repeat(64) },
        body: raw.body,
      });
      expect(forged.status).toBe(401);
      expect(await storedEvents()).toHaveLength(1);
    } finally {
      server.stop(true);
    }
  });

  test("a route whose intake throws answers 503", async () => {
    const server = startServer({
      hostname: "127.0.0.1",
      port: 0,
      webhooks: false,
      issueIntake: {
        handleWebhook: async () => {
          throw new Error("database down");
        },
      },
    });
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/webhooks/issues/fake`, {
        method: "POST",
        body: "{}",
      });
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ ok: false, reason: "unavailable" });
    } finally {
      server.stop(true);
    }
  });
});

describe("instances added while Paws runs", () => {
  test("a registered instance gets a webhook address, and its own rule and catch-up position", async () => {
    await seedWorkspace();
    const { intake, calls } = await makeIntake({ providers: [] });
    const added = createFakeIssueProvider({ instance: "added", now });
    added.addIssue({ externalId: "iss-1", key: "FAKE-1", title: "Do it" });
    added.users.set("actor-9", { id: "actor-9", name: "Nine", email: null });
    const event = added.record({
      externalId: "iss-1",
      event: "start_requested",
      actorId: "actor-9",
    });
    expect((await intake.handleWebhook("added", added.deliver([event]).request)).status).toBe(404);

    const asked: string[] = [];
    const cursors: (string | null)[] = [];
    let cursor: string | null = "0";
    intake.register(instanceOf(added), {
      // Why: The intake's own rule would refuse this actor: the source shares no email.
      authorize: async (actor, context) => {
        asked.push(`${context.instance}:${actor.id}`);
        return { workspaceId: "workspace", userId: "member-1" };
      },
      cursor: {
        read: async () => cursor,
        async write(next) {
          cursors.push(next);
          cursor = next;
        },
      },
    });
    expect(intake.instances()).toEqual(["added"]);
    expect(() => intake.register(instanceOf(added))).toThrow("Duplicate");

    expect((await intake.handleWebhook("added", added.deliver([event]).request)).status).toBe(200);
    await intake.drain();
    expect(asked).toEqual(["added:actor-9"]);
    expect(calls.start.map((request) => request.owner)).toEqual([
      { workspaceId: "workspace", userId: "member-1" },
    ]);

    expect(await intake.pollOnce("added")).toBe(0);
    expect(cursors).toEqual(["1:0:0"]);
    const kept = await store.db.run(function* (q) {
      return yield* q.all(q.orm.select().from(q.t.issueProviderCursor));
    });
    expect(kept).toEqual([]);
  });

  test("an unregistered instance answers 404 and its stored events are refused", async () => {
    await seedWorkspace();
    const { intake, calls } = await makeIntake({ providers: [] });
    intake.register(instanceOf(provider));
    provider.addIssue({ externalId: "iss-1", key: "FAKE-1", title: "Do it" });
    const event = provider.record({
      externalId: "iss-1",
      event: "start_requested",
      actorId: "actor-1",
    });
    // Why: The first try fails, so the event is still stored when the instance goes away.
    provider.failures.set("load", [new Error("source down")]);
    expect((await intake.handleWebhook("fake", provider.deliver([event]).request)).status).toBe(
      200,
    );
    await intake.drain();
    expect((await storedEvent(event.eventId))?.outcome).toBeNull();
    intake.unregister("fake");
    expect(intake.instances()).toEqual([]);
    clock += 30_000;
    await intake.drain();
    expect(calls.start).toEqual([]);
    expect((await storedEvent(event.eventId))?.outcome).toBe("refused");
    expect((await intake.handleWebhook("fake", provider.deliver([event]).request)).status).toBe(
      404,
    );
    await expect(intake.pollOnce("fake")).rejects.toThrow("Unknown issue provider instance");
  });
});
