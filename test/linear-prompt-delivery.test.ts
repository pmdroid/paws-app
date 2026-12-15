import { expect, test } from "bun:test";
import { join } from "node:path";
import { systemClock } from "../src/core";
import {
  acceptLinearStop,
  activateLinearItem,
  applyWorkItemEvent,
  beginImplementRun,
  bindLinearSessionTask,
  enterMergeQueue,
  ensureLinearSession,
  getWorkItem,
  insertQueuedItem,
  JobLoop,
  listOutbox,
  OutboxDispatcher,
  recordLinearInstallation,
  requireLinearTaskDelegation,
  syncSteps,
  type Db,
} from "../src/db";
import {
  createFakeLinearAccessReads,
  createFakeLinearIssueLifecycle,
  createFakeTracker,
  createInboxStore,
  createLinearIntake,
  type AcceptedLinearEvent,
} from "../src/linear";
import { attachOrchestrator, LinearTaskAccess } from "../src/loop";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { waitFor } from "./wait-for";

type State = "merge_queue" | "verifying" | "awaiting_input";

async function row(db: Db, dedupeKey: string) {
  const rows = await db.run((q) => q.all(q.orm.select().from(q.t.inboxEvent)));
  return rows.find((entry) => entry.dedupeKey === dedupeKey);
}

async function fixture(state: State, failures = 0) {
  const { db, close } = await tempStore();
  const item = await insertQueuedItem(db);
  const scope = { organizationId: "org", oauthClientId: "client", appUserId: "app" };
  await ensureLinearSession(db, { sessionId: "session", issueId: item.linearIssueId });
  await bindLinearSessionTask(db, "session", item.delegationId, { actorId: "human" });
  await activateLinearItem(db, "session", item.id);
  await recordLinearInstallation(db, {
    ...scope,
    sessionId: "session",
    teamId: "team",
    observedAtMs: 1,
  });
  await requireLinearTaskDelegation(db, {
    itemId: item.id,
    issueId: item.linearIssueId,
    teamId: "team",
    appUserId: "app",
    humanActorId: "human",
  });
  await beginImplementRun(db, item.id, 1);
  if (state === "merge_queue") await enterMergeQueue(db, item.id, { phase: "merge_queue" });
  else await applyWorkItemEvent(db, item.id, "turn_ended");
  if (state === "awaiting_input") await applyWorkItemEvent(db, item.id, "blocking_question");
  const access = createFakeLinearAccessReads({
    installation: scope,
    sessions: [{ ...scope, sessionId: "session", issueId: item.linearIssueId, teamId: "team" }],
    teams: ["team"],
  });
  const lifecycle = createFakeLinearIssueLifecycle({
    id: item.linearIssueId,
    teamId: "team",
    assigneeId: "human",
    delegateId: "app",
    stateType: "started",
  });
  const tracker = createFakeTracker([]);
  const gate = new LinearTaskAccess(db, {
    access: access.adapter,
    lifecycle,
    oauthClientId: "client",
    appUserId: "app",
    stopSession: () => syncSteps(() => {}),
  });
  const orchestrator = attachOrchestrator({
    store: db,
    jobs: new JobLoop(db, systemClock),
    outbox: new OutboxDispatcher(db, systemClock),
    tracker,
    pawsRoot: join(tempHome(), "paws"),
    linearTaskModes: true,
    linearAccess: gate,
  });
  const store = createInboxStore(db);
  const abort = new AbortController();
  const clock = { now: Date.now() };
  let failing = failures;
  const intake = createLinearIntake({
    store,
    tracker,
    followUp: (event) => orchestrator.onLinearEvent(event, { awaitAdmission: false }),
    beforeEvent: async (event, request) => {
      if (failing-- > 0) throw new Error("Linear read timed out");
      return gate.accept(event, request);
    },
    signal: abort.signal,
    now: () => clock.now,
    log: () => {},
  });
  async function attempt(dedupeKey: string) {
    const before = (await row(db, dedupeKey))?.attempts ?? 0;
    intake.queue.wake();
    await waitFor(
      async () => {
        const current = await row(db, dedupeKey);
        return current?.handled === 1 || (current?.attempts ?? 0) > before;
      },
      { what: `${dedupeKey} to be delivered or scheduled for retry` },
    );
    await intake.queue.idle();
  }
  return {
    db,
    item,
    gate,
    lifecycle,
    clock,
    attempt,
    async deliver(event: AcceptedLinearEvent) {
      await store.commit(event);
      await attempt(event.dedupeKey);
    },
    async close() {
      await intake.queue.stop();
      await orchestrator.shutdown();
      abort.abort();
      await close();
    },
  };
}

function prompt(
  issueId: string,
  source: "webhook" | "poll",
  createdAtMs = Date.now(),
): AcceptedLinearEvent {
  const body = "Please also rename the file.";
  return {
    dedupeKey: "activity:a1",
    deliveryId: source === "webhook" ? "delivery-a1" : null,
    source,
    action: "prompted",
    sessionId: "session",
    issueId,
    activityId: "a1",
    body,
    signal: null,
    updatedAtMs: createdAtMs,
    activityCreatedAtMs: createdAtMs,
    actorId: "human",
    payload: JSON.stringify(
      source === "webhook"
        ? {
            type: "AgentSessionEvent",
            action: "prompted",
            organizationId: "org",
            oauthClientId: "client",
            appUserId: "app",
            agentSession: { id: "session", issue: { id: issueId, teamId: "team" } },
            agentActivity: { id: "a1", body, userId: "human" },
          }
        : { activityId: "a1", actorId: "human", body },
    ),
  };
}

async function restartedWithFeedback(db: Db, itemId: string) {
  const jobs = await db.run((q) => q.all(q.orm.select().from(q.t.job)));
  return (
    (await getWorkItem(db, itemId))?.state === "queued" &&
    jobs.some((job) => JSON.stringify(job.payload).includes('"reason":"follow_up"'))
  );
}

for (const [state, source] of [
  ["merge_queue", "webhook"],
  ["merge_queue", "poll"],
  ["verifying", "webhook"],
  ["awaiting_input", "webhook"],
] as const)
  test(`a ${source} prompt restarts an item in ${state} with the feedback`, async () => {
    const f = await fixture(state);
    try {
      await f.deliver(prompt(f.item.linearIssueId, source));
      expect((await row(f.db, "activity:a1"))?.handled).toBe(1);
      expect(await restartedWithFeedback(f.db, f.item.id)).toBe(true);
    } finally {
      await f.close();
    }
  });

test("an access reconcile that overlaps a prompt checks the newer generation instead of failing", async () => {
  const f = await fixture("merge_queue");
  try {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const inspect = f.lifecycle.inspect;
    let first = true;
    f.lifecycle.inspect = async (id, options) => {
      if (first) {
        first = false;
        entered.resolve();
        await release.promise;
      }
      return inspect(id, options);
    };
    const reconciling = f.gate.reconcile(f.item.linearIssueId);
    await entered.promise;
    await f.deliver(prompt(f.item.linearIssueId, "webhook"));
    release.resolve();
    await reconciling;
    expect(await restartedWithFeedback(f.db, f.item.id)).toBe(true);
  } finally {
    await f.close();
  }
});

test("a prompt that a Stop overtook gets one reply and is marked handled", async () => {
  const f = await fixture("merge_queue");
  try {
    const sentAt = Date.now() - 1_000;
    await acceptLinearStop(f.db, "session", "stop-1", Date.now());
    await f.deliver(prompt(f.item.linearIssueId, "webhook", sentAt));
    await f.deliver({ ...prompt(f.item.linearIssueId, "poll", sentAt), dedupeKey: "poll:a1" });
    expect((await row(f.db, "activity:a1"))?.handled).toBe(1);
    const replies = (await listOutbox(f.db)).filter((entry) =>
      String((entry.payload as { body?: unknown }).body).startsWith(
        "Paws couldn't deliver this message: the session was stopped.",
      ),
    );
    expect(replies.length).toBe(1);
    expect(replies[0]!.delivery).toBe("stop");
    expect((await getWorkItem(f.db, f.item.id))?.state).toBe("merge_queue");
  } finally {
    await f.close();
  }
});

test("a prompt refused by a transient error stays unhandled and is delivered on the next attempt", async () => {
  const f = await fixture("merge_queue", 1);
  try {
    await f.deliver(prompt(f.item.linearIssueId, "webhook"));
    const failed = await row(f.db, "activity:a1");
    expect(failed?.handled).toBe(0);
    expect(failed?.attempts).toBe(1);
    expect(failed?.lastError).toBe("Linear read timed out");
    f.clock.now = failed!.nextAttemptAt! + 1;
    await f.attempt("activity:a1");
    expect((await row(f.db, "activity:a1"))?.handled).toBe(1);
    expect(await restartedWithFeedback(f.db, f.item.id)).toBe(true);
  } finally {
    await f.close();
  }
});
