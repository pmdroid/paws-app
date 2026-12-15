import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { join } from "node:path";
import { JOB_KIND, systemClock } from "../src/core";
import {
  advanceLinearSessionGeneration,
  applyWorkItemEvent,
  beginImplementRun,
  bindLinearSessionTask,
  bindWorkItemRepository,
  ensureLinearSession,
  getWorkItem,
  insertQueuedItem,
  JobLoop,
  listJobs,
  listPendingLinearTurns,
  OutboxDispatcher,
  recordItemPullRequest,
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
  type IntakeDecision,
} from "../src/linear";
import { attachOrchestrator, LinearTaskAccess } from "../src/loop";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { waitFor } from "./wait-for";

const scope = { organizationId: "org", oauthClientId: "client", appUserId: "app" };

async function fixture(
  state: "merge_queue" | "verifying" | "awaiting_input",
  options: { onGitHub?: (db: Db) => Promise<void>; authorize?: () => IntakeDecision } = {},
) {
  const { db, close } = await tempStore();
  const item = await insertQueuedItem(db);
  const issueId = item.linearIssueId;
  await ensureLinearSession(db, { sessionId: "session", issueId });
  await bindLinearSessionTask(db, "session", item.delegationId, { actorId: "human" });
  await recordLinearInstallation(db, {
    ...scope,
    sessionId: "session",
    teamId: "team",
    observedAtMs: 1,
  });
  const owner = { itemId: item.id, issueId, teamId: "team", appUserId: "app" };
  await requireLinearTaskDelegation(db, { ...owner, humanActorId: "human" });
  await beginImplementRun(db, item.id, 1);
  await applyWorkItemEvent(db, item.id, "turn_ended");
  if (state === "merge_queue") await applyWorkItemEvent(db, item.id, "closeout_accepted");
  if (state === "awaiting_input") await applyWorkItemEvent(db, item.id, "blocking_question");
  const onGitHub = options.onGitHub;
  if (onGitHub) {
    await bindWorkItemRepository(db, item.id, { owner: "acme", repo: "one", remoteUrl: "x" });
    const pullUrl = "https://github.com/acme/one/pull/7";
    await recordItemPullRequest(db, { itemId: item.id, pullNumber: 7, pullUrl, openedAt: 1 });
  }
  const lifecycle = createFakeLinearIssueLifecycle({
    id: issueId,
    teamId: "team",
    assigneeId: "human",
    delegateId: "app",
    stateType: "started",
  });
  const tracker = createFakeTracker([]);
  const gate = new LinearTaskAccess(db, {
    access: createFakeLinearAccessReads({
      installation: scope,
      sessions: [{ ...scope, sessionId: "session", issueId, teamId: "team" }],
      teams: ["team"],
    }).adapter,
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
    ...(options.authorize ? { authorizeLinearEvent: async () => options.authorize!() } : {}),
    githubForRepository: () => ({
      appId: "1",
      installationId: "2",
      privateKeyPem: "unused",
      client: {
        request: async () => {
          await onGitHub?.(db);
          return { status: 404, body: null };
        },
      },
      tokenProvider: { mode: "app" as const, tokenFor: async () => "token" },
    }),
  });
  let clock = 1_000_000;
  const inbox = createInboxStore(db);
  const intake = createLinearIntake({
    store: inbox,
    tracker,
    signal: new AbortController().signal,
    now: () => clock,
    log: () => {},
    beforeEvent: (event, request) => gate.accept(event, request),
    followUp: (event) => orchestrator.onLinearEvent(event),
  });
  const row = async () =>
    (await db.run((q) =>
      q.one(
        q.orm
          .select({
            handled: q.t.inboxEvent.handled,
            attempts: q.t.inboxEvent.attempts,
            nextAttemptAt: q.t.inboxEvent.nextAttemptAt,
            lastError: q.t.inboxEvent.lastError,
          })
          .from(q.t.inboxEvent)
          .where(eq(q.t.inboxEvent.dedupeKey, "activity:a1")),
      ),
    ))!;
  const settle = async () => {
    const attempts = (await row()).attempts;
    intake.queue.wake();
    await waitFor(async () => {
      const current = await row();
      return current.handled === 1 || current.attempts > attempts;
    });
    await intake.queue.idle();
  };
  const resumes = async () =>
    (await listJobs(db)).filter((job) => job.queue === JOB_KIND.resume && job.status === "pending");
  return {
    db,
    item,
    gate,
    lifecycle,
    tracker,
    row,
    resumes,
    state: async () => (await getWorkItem(db, item.id))?.state,
    handoff: async () =>
      ((await resumes())[0]?.payload as { handoff?: string } | undefined)?.handoff ?? "",
    deliver: async (body: string, source: "webhook" | "poll" = "webhook") => {
      await inbox.commit({
        dedupeKey: "activity:a1",
        deliveryId: source === "webhook" ? "delivery-a1" : null,
        source,
        action: "prompted",
        sessionId: "session",
        issueId,
        activityId: "a1",
        body,
        signal: null,
        updatedAtMs: clock,
        payload: JSON.stringify({
          type: "AgentSessionEvent",
          ...scope,
          agentSession: { id: "session", issue: { id: issueId, team: { id: "team" } } },
        }),
      });
      await settle();
    },
    retry: async () => {
      clock = (await row()).nextAttemptAt!;
      await settle();
    },
    close: async () => {
      await intake.queue.stop();
      await intake.onEvent.close();
      await orchestrator.shutdown().catch(() => undefined);
      await close();
    },
  };
}

for (const state of ["merge_queue", "verifying", "awaiting_input"] as const)
  for (const source of ["webhook", "poll"] as const)
    test(`a ${source} prompt for an item in ${state} restarts it with the feedback`, async () => {
      const f = await fixture(state);
      try {
        await f.deliver("Rename the helper", source);
        expect(await f.row()).toMatchObject({ handled: 1, attempts: 0 });
        expect(await f.state()).toBe("queued");
        const jobs = await f.resumes();
        expect(jobs).toHaveLength(1);
        expect(jobs[0]!.payload).toMatchObject({ reason: "follow_up" });
        expect(await f.handoff()).toBe("Rename the helper");
      } finally {
        await f.close();
      }
    }, 20_000);

test("a prompt delivered while an access reconcile is in flight restarts the item and the reconcile completes", async () => {
  const f = await fixture("merge_queue");
  try {
    const held = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const inspect = f.lifecycle.inspect.bind(f.lifecycle);
    let calls = 0;
    f.lifecycle.inspect = async (issueId, options) => {
      if (calls++ === 0) {
        entered.resolve();
        await held.promise;
      }
      return inspect(issueId, options);
    };
    const reconcile = f.gate.reconcile(f.item.linearIssueId);
    await entered.promise;
    await f.deliver("Keep the old name");
    held.resolve();
    await reconcile;
    expect(await f.row()).toMatchObject({ handled: 1, attempts: 0 });
    expect(await f.state()).toBe("queued");
    expect(await f.handoff()).toBe("Keep the old name");
  } finally {
    await f.close();
  }
}, 20_000);

test.each([
  [
    "the session generation moves during delivery",
    "Paws is still preparing your update and will deliver it shortly.",
  ],
  ["a Linear read fails", "Linear returned 503"],
])(
  "a prompt refused because %s stays unhandled and restarts the item on the next attempt",
  async (_case, error) => {
    let faults = 0;
    const moves = error !== "Linear returned 503";
    const f = await fixture("merge_queue", {
      onGitHub: async (db) => {
        if (moves && faults++ === 0) await advanceLinearSessionGeneration(db, "session");
      },
    });
    try {
      const inspect = f.lifecycle.inspect.bind(f.lifecycle);
      f.lifecycle.inspect = async (issueId, options) => {
        if (!moves && faults++ === 0) throw new Error(error);
        return inspect(issueId, options);
      };
      await f.deliver("Use the shorter label");
      expect(faults).toBeGreaterThan(0);
      expect(await f.row()).toMatchObject({ handled: 0, attempts: 1, lastError: error });
      expect(await f.resumes()).toEqual([]);
      expect(await f.state()).toBe("merge_queue");
      await f.retry();
      expect(await f.row()).toMatchObject({ handled: 1, attempts: 1 });
      expect(await f.state()).toBe("queued");
      expect((await f.handoff()).split("\n\n")[0]).toBe("Use the shorter label");
    } finally {
      await f.close();
    }
  },
  20_000,
);

test("a prompt from an unauthorised author is still refused", async () => {
  const reason = "Only active members of the Paws workspace can work with Paws.";
  const f = await fixture("merge_queue", { authorize: () => ({ outcome: "refused", reason }) });
  try {
    await f.deliver("Merge it now");
    expect(await f.row()).toMatchObject({ handled: 1, attempts: 0 });
    expect(await f.state()).toBe("merge_queue");
    expect(await f.resumes()).toEqual([]);
    expect(await listPendingLinearTurns(f.db, "session")).toEqual([]);
    expect(f.tracker.progress).toEqual([]);
  } finally {
    await f.close();
  }
}, 20_000);
