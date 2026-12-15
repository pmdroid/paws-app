import { expect, test } from "bun:test";
import { join } from "node:path";
import { eq } from "drizzle-orm";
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

const row = async (db: Db, k: string) =>
  (await db.run((q) => q.all(q.orm.select().from(q.t.inboxEvent)))).find((e) => e.dedupeKey === k);

async function fixture(state: "merge_queue" | "verifying" | "awaiting_input", failures = 0) {
  const { db, close } = await tempStore();
  const item = await insertQueuedItem(db);
  const scope = { organizationId: "org", oauthClientId: "client", appUserId: "app" };
  const session = { sessionId: "session", teamId: "team" };
  await ensureLinearSession(db, { sessionId: "session", issueId: item.linearIssueId });
  await bindLinearSessionTask(db, "session", item.delegationId, { actorId: "human" });
  await activateLinearItem(db, "session", item.id);
  await recordLinearInstallation(db, { ...scope, ...session, observedAtMs: 1 });
  const task = { issueId: item.linearIssueId, teamId: "team", appUserId: "app" };
  await requireLinearTaskDelegation(db, { ...task, itemId: item.id, humanActorId: "human" });
  await beginImplementRun(db, item.id, 1);
  if (state === "merge_queue") await enterMergeQueue(db, item.id, { phase: "merge_queue" });
  else await applyWorkItemEvent(db, item.id, "turn_ended");
  if (state === "awaiting_input") await applyWorkItemEvent(db, item.id, "blocking_question");
  const access = createFakeLinearAccessReads({
    installation: scope,
    sessions: [{ ...scope, ...session, issueId: item.linearIssueId }],
    teams: ["team"],
  });
  const owner = { assigneeId: "human", delegateId: "app", stateType: "started" } as const;
  const lifecycle = createFakeLinearIssueLifecycle({ ...owner, ...session, id: task.issueId });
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
    await waitFor(async () => {
      const current = await row(db, dedupeKey);
      return current?.handled === 1 || (current?.attempts ?? 0) > before;
    });
    await intake.queue.idle();
  }
  async function deliver(event: AcceptedLinearEvent) {
    await store.commit(event);
    await attempt(event.dedupeKey);
  }
  async function stop() {
    await intake.queue.stop();
    await orchestrator.shutdown();
    abort.abort();
    await close();
  }
  return { db, item, gate, lifecycle, tracker, clock, attempt, deliver, close: stop };
}

function prompt(issueId: string, source: "webhook" | "poll", createdAtMs = Date.now()) {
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
  } satisfies AcceptedLinearEvent;
}

async function restartedWithFeedback(db: Db, itemId: string) {
  const jobs = await db.run((q) => q.all(q.orm.select().from(q.t.job)));
  return (
    (await getWorkItem(db, itemId))?.state === "queued" &&
    jobs.some((job) => JSON.stringify(job.payload).includes('"reason":"follow_up"')) &&
    JSON.stringify(jobs).includes("Please also rename the file.")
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
    f.lifecycle.inspect = async (id, options) => {
      f.lifecycle.inspect = inspect;
      entered.resolve();
      await release.promise;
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

test("a prompt that a Stop overtook stays unhandled until its one reply reaches Linear", async () => {
  const f = await fixture("merge_queue");
  try {
    const send = f.tracker.postProgress;
    f.tracker.postProgress = async () => {
      f.tracker.postProgress = send;
      throw new Error("Linear returned 503");
    };
    await acceptLinearStop(f.db, "session", "stop-1", Date.now());
    await f.deliver(prompt(f.item.linearIssueId, "webhook", Date.now() - 1_000));
    const failed = await row(f.db, "activity:a1");
    expect(failed?.handled).toBe(0);
    const refusal = "Paws couldn't deliver this message: the session was stopped.";
    const replies = async () =>
      (await listOutbox(f.db)).filter((e) => JSON.stringify(e).includes(refusal));
    const { id } = (await replies())[0]!;
    await f.db.run((q) =>
      q.exec(q.orm.update(q.t.outbox).set({ status: "dead" }).where(eq(q.t.outbox.id, id))),
    );
    f.clock.now = failed!.nextAttemptAt! + 1;
    await f.attempt("activity:a1");
    expect((await row(f.db, "activity:a1"))?.handled).toBe(1);
    expect((await replies()).map((e) => [e.status, e.orderingKey])).toEqual([["sent", null]]);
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
    expect(failed).toMatchObject({ handled: 0, attempts: 1, lastError: "Linear read timed out" });
    f.clock.now = failed!.nextAttemptAt! + 1;
    await f.attempt("activity:a1");
    expect((await row(f.db, "activity:a1"))?.handled).toBe(1);
    expect(await restartedWithFeedback(f.db, f.item.id)).toBe(true);
  } finally {
    await f.close();
  }
});
