import { afterEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { join } from "node:path";
import { CommandBus, FakeClock, JOB_KIND } from "../src/core";
import {
  applyWorkItemEvent,
  beginMergeCall,
  endMergeCall,
  drainCommands,
  bindLinearSessionTask,
  getWorkItem,
  listJobs,
  listOutbox,
  OutboxDispatcher,
  recordConfirmedRemoteMerge,
  recordLinearInstallation,
  setJournalSink,
} from "../src/db";
import { intakeDelegatedIssue } from "../src/intake";
import {
  createFakeTracker,
  createInboxStore,
  linearIssueClosedEvent,
  openLinear,
  parseAgentEvent,
  parseLinearIssueClosed,
  parsePolledUndelegation,
  startCatchUpPoller,
  type AcceptedLinearEvent,
  type IntakeSighting,
  writeStoredToken,
} from "../src/linear";
import {
  closeClosedIssueTasks,
  deliverLinearOutbox,
  issueClosedResponse,
  stopUndelegatedIssue,
} from "../src/loop";
import { startServer } from "../src/server";
import { createLiveStatusProvider } from "../src/dashboard";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const scope = { organizationId: "org", oauthClientId: "client", appUserId: "app" };
const secret = "fake-webhook-secret";

async function fixture() {
  const home = tempHome();
  const { db, close } = await tempStore();
  cleanup.push(close);
  const tracker = createFakeTracker([
    {
      linearIssueId: "issue",
      identifier: "ENG-1",
      title: "Task",
      description: null,
      subIssues: [],
    },
  ]);
  const task = await intakeDelegatedIssue(db, tracker, { linearIssueId: "issue" });
  if (!task.ok) throw new Error("Unexpected issue cycle");
  await recordLinearInstallation(db, {
    ...scope,
    sessionId: "session",
    teamId: "team",
    observedAtMs: 1,
  });
  await bindLinearSessionTask(db, "session", task.delegation.id, { actorId: "human" });
  const journal: string[] = [];
  const restore = setJournalSink((line) => journal.push(line));
  cleanup.push(restore);
  return { home, db, task, item: task.items[0]!, journal };
}

function issueUpdate(stateType: string, updatedFrom: Record<string, unknown> = { stateId: "old" }) {
  const at = new Date(Date.now() + 1_000).toISOString();
  return {
    ...scope,
    type: "Issue",
    action: "update",
    createdAt: at,
    data: {
      id: "issue",
      identifier: "ENG-1",
      stateId: "closed",
      state: { id: "closed", type: stateType, name: stateType },
      ...(stateType === "completed" ? { completedAt: at } : {}),
      ...(stateType === "canceled" || stateType === "duplicate" ? { canceledAt: at } : {}),
    },
    updatedFrom,
  };
}

test("a failed task whose issue moves to Done leaves Needs a person and completes its session without reading Linear", async () => {
  const f = await fixture();
  await applyWorkItemEvent(f.db, f.item.id, "start_timed_out");
  const status = createLiveStatusProvider(f.db);
  const needsPerson = async () =>
    (await status.issues()).issues
      .filter((item) => item.state === "needs_human")
      .map((item) => item.title);
  expect(await needsPerson()).toEqual(["Task"]);

  await writeStoredToken(f.db, join(f.home, "secrets"), {
    accessToken: "fake-access",
    refreshToken: "fake-refresh",
    expiresAtMs: Date.now() + 600_000,
    actor: "app",
    scope: "read,write",
  });
  const requests: { query: string; body: unknown }[] = [];
  const bus = new CommandBus();
  const notified: string[] = [];
  bus.subscribe((command) => notified.push(command.itemId));
  const interrupted: string[] = [];
  const handled = Promise.withResolvers<void>();
  const opened = await openLinear({
    db: f.db,
    store: f.db,
    secretsDir: join(f.home, "secrets"),
    env: { LINEAR_CLIENT_ID: "client", LINEAR_APP_USER_ID: "app" },
    beforeEvent: async (event) => {
      const closed = parseLinearIssueClosed(event);
      if (closed)
        await closeClosedIssueTasks(f.db, linearIssueClosedEvent(closed), {
          notify: (command) => bus.emit(command),
          interrupt: async (sessionId) => {
            interrupted.push(sessionId);
          },
        });
      handled.resolve();
      return false;
    },
    fetch: async (_url, init) => {
      const data = JSON.parse(String(init?.body));
      if (String(data.query).includes("agentSessionUpdate"))
        return Response.json({
          data: { agentSessionUpdate: { success: true, agentSession: { id: data.variables.id } } },
        });
      requests.push({ query: data.query, body: data.variables?.input?.content?.body });
      return Response.json({
        data: { agentActivityCreate: { success: true, agentActivity: { id: "sent" } } },
      });
    },
  });
  const server = startServer({
    port: 0,
    linearWebhookSecret: secret,
    linearWebhook: opened.webhook,
    webhooks: true,
  });
  cleanup.push(() => server.stop(true));
  const raw = JSON.stringify({ ...issueUpdate("completed"), webhookTimestamp: Date.now() });
  const response = await fetch(new URL("/webhooks/linear", server.url), {
    method: "POST",
    headers: {
      "linear-delivery": "issue-done",
      "linear-signature": createHmac("sha256", secret).update(raw).digest("hex"),
    },
    body: raw,
  });
  expect(response.status).toBe(200);
  await handled.promise;

  expect((await getWorkItem(f.db, f.item.id))?.state).toBe("cancelled");
  expect(await needsPerson()).toEqual([]);
  expect(notified).toEqual([f.item.id]);
  expect(interrupted).toEqual(["session"]);
  expect(f.journal.some((line) => line.includes("ENG-1 cancelled") && line.includes("Done"))).toBe(
    true,
  );

  const dispatcher = new OutboxDispatcher(f.db, new FakeClock(Date.now() + 10_000));
  dispatcher.setHandler((message, context) =>
    deliverLinearOutbox(message, opened.tracker!, async () => {}, context),
  );
  while ((await dispatcher.tick()).length > 0) await dispatcher.idle();
  expect(requests.map((request) => request.body)).toEqual([
    issueClosedResponse("completed", "Linear"),
  ]);
  expect(requests.every((request) => request.query.trim().startsWith("mutation"))).toBe(true);
  const responses = (await listOutbox(f.db)).filter(
    (row) => (row.payload as { kind?: string }).kind === "response",
  );
  expect(responses).toHaveLength(1);
  expect(responses[0]!.payload).toMatchObject({ sessionId: "session", kind: "response" });
});

test("an issue moved to Canceled cancels a queued task", async () => {
  const f = await fixture();
  const notified: string[] = [];
  const event = parseAgentEvent(
    JSON.stringify(issueUpdate("canceled")),
    "issue-canceled",
    Date.now(),
  )!;
  const closed = parseLinearIssueClosed(event);
  expect(closed).toMatchObject({ issueId: "issue", organizationId: "org", stateType: "canceled" });
  const outcomes = await closeClosedIssueTasks(f.db, linearIssueClosedEvent(closed!), {
    notify: (command) => notified.push(command.itemId),
  });
  expect(outcomes).toEqual([{ itemId: f.item.id, outcome: "cancelled" }]);
  expect((await getWorkItem(f.db, f.item.id))?.state).toBe("cancelled");
  expect(notified).toEqual([f.item.id]);
  const responses = (await listOutbox(f.db)).filter(
    (row) => (row.payload as { kind?: string }).kind === "response",
  );
  expect(responses.map((row) => (row.payload as { body: string }).body)).toEqual([
    issueClosedResponse("cancelled", "Linear"),
  ]);
  expect(f.journal.some((line) => line.includes("ENG-1 cancelled"))).toBe(true);
});

test("a failed task whose issue moves to Duplicate is cancelled with the canceled response", async () => {
  const f = await fixture();
  await applyWorkItemEvent(f.db, f.item.id, "start_timed_out");
  expect((await getWorkItem(f.db, f.item.id))?.state).toBe("failed");
  const closed = parseLinearIssueClosed(
    parseAgentEvent(JSON.stringify(issueUpdate("duplicate")), "issue-duplicate", Date.now())!,
  )!;
  expect(closed.stateType).toBe("canceled");
  expect(
    await closeClosedIssueTasks(f.db, linearIssueClosedEvent(closed), { notify: () => {} }),
  ).toEqual([{ itemId: f.item.id, outcome: "cancelled" }]);
  expect((await getWorkItem(f.db, f.item.id))?.state).toBe("cancelled");
  const responses = (await listOutbox(f.db)).filter(
    (row) => (row.payload as { kind?: string }).kind === "response",
  );
  expect(responses.map((row) => (row.payload as { body: string }).body)).toEqual([
    issueClosedResponse("cancelled", "Linear"),
  ]);
});

test("a confirmed merge from the task's own branch completes the task as merged", async () => {
  const f = await fixture();
  for (const step of ["dispatched", "turn_ended", "closeout_accepted"] as const)
    await applyWorkItemEvent(f.db, f.item.id, step);
  await recordConfirmedRemoteMerge(f.db, {
    itemId: f.item.id,
    repositoryOwner: "acme",
    repositoryName: "app",
    pullNumber: 7,
    pullUrl: null,
    mergeSha: "abc",
    confirmedAt: Date.now(),
  });
  const closed = parseLinearIssueClosed(
    parseAgentEvent(JSON.stringify(issueUpdate("completed")), "issue-merged", Date.now())!,
  )!;
  const outcomes = await closeClosedIssueTasks(f.db, linearIssueClosedEvent(closed), {
    notify: () => {},
  });
  expect(outcomes).toEqual([{ itemId: f.item.id, outcome: "merged" }]);
  expect((await getWorkItem(f.db, f.item.id))?.state).toBe("merged");
});

test("Done cancels a merge-queue task without a confirmed merge and completes its session", async () => {
  const f = await fixture();
  for (const step of ["dispatched", "turn_ended", "closeout_accepted"] as const)
    await applyWorkItemEvent(f.db, f.item.id, step);
  const closed = parseLinearIssueClosed(
    parseAgentEvent(JSON.stringify(issueUpdate("completed")), "issue-queued", Date.now())!,
  )!;
  expect(
    await closeClosedIssueTasks(f.db, linearIssueClosedEvent(closed), { notify: () => {} }),
  ).toEqual([{ itemId: f.item.id, outcome: "cancelled" }]);
  expect((await getWorkItem(f.db, f.item.id))?.state).toBe("cancelled");
  const responses = (await listOutbox(f.db)).filter(
    (row) => (row.payload as { kind?: string }).kind === "response",
  );
  expect(responses.map((row) => (row.payload as { body: string }).body)).toEqual([
    issueClosedResponse("completed", "Linear"),
  ]);
  expect(
    (await listJobs(f.db)).some(
      (job) =>
        job.queue === JOB_KIND.closeStoppedPull &&
        (job.payload as { itemId?: string }).itemId === f.item.id,
    ),
  ).toBe(true);
});

test("a task created after the issue closed is a later delegation and stays", async () => {
  const f = await fixture();
  const outcomes = await closeClosedIssueTasks(
    f.db,
    linearIssueClosedEvent({
      issueId: "issue",
      organizationId: "org",
      identifier: "ENG-1",
      stateType: "completed",
      closedAtMs: 0,
    }),
    { notify: () => {} },
  );
  expect(outcomes).toEqual([]);
  expect((await getWorkItem(f.db, f.item.id))?.state).toBe("queued");
});

test("the catch-up poll closes the tasks of an issue whose webhook was missed", async () => {
  const f = await fixture();
  await applyWorkItemEvent(f.db, f.item.id, "start_timed_out");
  const store = createInboxStore(f.db);
  const closedAtMs = Date.now() + 1_000;
  const sighting: IntakeSighting = {
    sessions: [],
    issues: [
      {
        id: "issue",
        identifier: "ENG-1",
        updatedAtMs: closedAtMs,
        labeled: false,
        delegated: false,
        closed: { stateType: "completed", closedAtMs },
      },
      {
        id: "unrelated",
        identifier: "ENG-9",
        updatedAtMs: closedAtMs,
        labeled: false,
        delegated: false,
        closed: { stateType: "completed", closedAtMs },
      },
    ],
    comments: [],
    activities: [],
    budget: null,
    caughtUp: true,
    queried: true,
  };
  const seen: AcceptedLinearEvent[] = [];
  const poller = startCatchUpPoller({
    source: { poll: async () => sighting },
    store,
    db: f.db,
    onEvent: async (event) => {
      seen.push(event);
      const closed = parseLinearIssueClosed(event);
      if (closed)
        await closeClosedIssueTasks(f.db, linearIssueClosedEvent(closed), { notify: () => {} });
      return false;
    },
    sleeper: { wait: () => new Promise(() => {}), wake: () => {} },
  });
  cleanup.push(() => void poller.stop());
  await poller.pollNow();
  expect(seen.map((event) => event.issueId)).toEqual(["issue"]);
  expect((await getWorkItem(f.db, f.item.id))?.state).toBe("cancelled");
  expect(await store.get(seen[0]!.dedupeKey)).not.toBeNull();
  expect((await store.listUnhandled()).map((event) => event.dedupeKey)).not.toContain(
    seen[0]!.dedupeKey,
  );
});

test("the catch-up poll stops the queued task of an issue no longer delegated to Paws", async () => {
  const f = await fixture();
  const store = createInboxStore(f.db);
  const updatedAtMs = Date.now() + 1_000;
  const issue = { identifier: "ENG-1", updatedAtMs, delegated: false, closed: null };
  const sighting: IntakeSighting = {
    sessions: [],
    issues: [
      { ...issue, id: "issue", labeled: false, undelegated: true },
      { ...issue, id: "unrelated", labeled: false, undelegated: true },
    ],
    comments: [],
    activities: [],
    budget: null,
    caughtUp: true,
    queried: true,
  };
  const seen: AcceptedLinearEvent[] = [];
  const stopped: string[] = [];
  const poller = startCatchUpPoller({
    source: { poll: async () => sighting },
    store,
    db: f.db,
    onEvent: async (event) => {
      seen.push(event);
      const undelegation = parsePolledUndelegation(event, scope.appUserId, scope.organizationId);
      if (undelegation)
        await stopUndelegatedIssue(f.db, undelegation, {
          notify: (command) => stopped.push(command.itemId),
        });
      return false;
    },
    sleeper: { wait: () => new Promise(() => {}), wake: () => {} },
  });
  cleanup.push(() => void poller.stop());
  await poller.pollNow();
  expect(seen.map((event) => event.issueId)).toEqual(["issue"]);
  expect(stopped).toEqual([f.item.id]);
  expect((await getWorkItem(f.db, f.item.id))?.state).toBe("cancelled");
  expect(await store.listUnhandled()).toEqual([]);
});

test("the catch-up poll leaves a task alone while its issue is delegated or labeled", async () => {
  const f = await fixture();
  const updatedAtMs = Date.now() + 1_000;
  const issue = { id: "issue", identifier: "ENG-1", updatedAtMs, closed: null };
  const seen: AcceptedLinearEvent[] = [];
  for (const state of [
    { delegated: true, undelegated: false, labeled: false },
    { delegated: false, undelegated: true, labeled: true },
  ]) {
    const poller = startCatchUpPoller({
      source: {
        poll: async () => ({
          sessions: [],
          issues: [{ ...issue, ...state }],
          comments: [],
          activities: [],
          budget: null,
          caughtUp: true,
          queried: true,
        }),
      },
      store: createInboxStore(f.db),
      db: f.db,
      onEvent: async (event) => {
        if (parsePolledUndelegation(event, scope.appUserId, scope.organizationId)) seen.push(event);
        return false;
      },
      sleeper: { wait: () => new Promise(() => {}), wake: () => {} },
    });
    cleanup.push(() => void poller.stop());
    await poller.pollNow();
  }
  expect(seen).toEqual([]);
  expect((await getWorkItem(f.db, f.item.id))?.state).toBe("queued");
});

describe("parseLinearIssueClosed", () => {
  const parse = (payload: object) =>
    parseLinearIssueClosed(parseAgentEvent(JSON.stringify(payload), "delivery", Date.now())!);

  test("only a state change into a completed or canceled state counts", () => {
    expect(parse(issueUpdate("completed"))?.stateType).toBe("completed");
    expect(parse(issueUpdate("canceled"))?.stateType).toBe("canceled");
    expect(parse(issueUpdate("started"))).toBeNull();
    expect(parse(issueUpdate("completed", { title: "Old" }))).toBeNull();
    expect(parse({ ...issueUpdate("completed"), action: "create" })).toBeNull();
    expect(parse({ ...issueUpdate("completed"), type: "Comment" })).toBeNull();
  });
});

for (const exit of ["closed", "undelegated"] as const) {
  test(`an issue ${exit} during a merge records a deferred cancel without interrupting the call`, async () => {
    const f = await fixture();
    await applyWorkItemEvent(f.db, f.item.id, "dispatched");
    await applyWorkItemEvent(f.db, f.item.id, "turn_ended");
    await applyWorkItemEvent(f.db, f.item.id, "closeout_accepted");
    const now = Date.now() + 1_000;
    await beginMergeCall(f.db, f.item.id, "head", now);
    let notified = 0;
    const interrupted: string[] = [];
    const options = {
      notify: () => {
        notified++;
      },
      interrupt: async (id: string) => {
        interrupted.push(id);
      },
    };
    if (exit === "closed") {
      const closed = parseLinearIssueClosed(
        parseAgentEvent(JSON.stringify(issueUpdate("canceled")), "closed", now)!,
      )!;
      expect(
        await closeClosedIssueTasks(f.db, linearIssueClosedEvent(closed), {
          ...options,
          now: () => now,
        }),
      ).toEqual([]);
    } else {
      await stopUndelegatedIssue(
        f.db,
        {
          organizationId: scope.organizationId,
          appUserId: scope.appUserId,
          issueId: "issue",
          createdAtMs: now,
        },
        options,
      );
    }
    expect(notified).toBe(0);
    expect(interrupted).toEqual([]);
    expect(await getWorkItem(f.db, f.item.id)).toMatchObject({
      state: "merge_queue",
      cancelRequested: false,
    });
    expect(
      (await listJobs(f.db)).filter(
        (job) => job.queue === JOB_KIND.command && job.status === "pending",
      ),
    ).toHaveLength(1);
    await endMergeCall(f.db, f.item.id);
    await drainCommands(f.db, new CommandBus(), now + 2_000);
    expect((await getWorkItem(f.db, f.item.id))?.state).toBe("cancelled");
  });
}
