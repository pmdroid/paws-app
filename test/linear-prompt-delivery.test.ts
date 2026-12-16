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
  enqueueOutbox,
  ensureLinearSession,
  getLinearSession,
  getWorkItem,
  insertQuestionRowSteps,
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
  const event = (
    activityId: string,
    body: string,
    updatedAtMs: number,
    source: "webhook" | "poll" = "webhook",
  ) => ({
    dedupeKey: `activity:${activityId}`,
    deliveryId: source === "webhook" ? `delivery-${activityId}` : null,
    source,
    action: "prompted" as const,
    sessionId: "session",
    issueId,
    activityId,
    body,
    signal: null as string | null,
    updatedAtMs,
    payload: JSON.stringify({
      type: "AgentSessionEvent",
      ...scope,
      agentSession: { id: "session", issue: { id: issueId, team: { id: "team" } } },
    }),
  });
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
    stop: async () => {
      await orchestrator.onLinearEvent({ ...event("s1", "", clock + 1), signal: "stop" });
    },
    deliver: async (body: string, source: "webhook" | "poll" = "webhook") => {
      await inbox.commit(event("a1", body, clock, source));
      await settle();
    },
    commit: async (activityId: string, body: string) => {
      await inbox.commit(event(activityId, body, clock + 2));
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

const REFUSAL =
  "Paws couldn't deliver this message: the session was stopped. Send it again or resume the item.";
const refusals = (f: { tracker: { progress: readonly { body?: string }[] } }) =>
  f.tracker.progress.filter((update) => update.body === REFUSAL);

test("a prompt that a Stop refused gets one reply before its row is handled", async () => {
  const f = await fixture("merge_queue");
  try {
    await f.stop();
    expect(await f.state()).toBe("paused");
    await f.deliver("Rename the helper");
    expect(await f.row()).toMatchObject({ handled: 1, attempts: 0 });
    expect(refusals(f)).toHaveLength(1);
    expect(await f.state()).toBe("paused");
    expect(await f.resumes()).toEqual([]);
  } finally {
    await f.close();
  }
}, 20_000);

const refusalRow = (db: Db, status: "dead" | null = null) =>
  db.run(function* (q) {
    const where = eq(q.t.outbox.idempotencyKey, "prompt-refused:activity:a1");
    if (status) yield* q.exec(q.orm.update(q.t.outbox).set({ status }).where(where));
    return (yield* q.all(q.orm.select().from(q.t.outbox).where(where))).map((row) => ({
      status: row.status,
      orderingKey: row.orderingKey,
    }));
  });

test.each([false, true])(
  "a refusal whose first send fails and then dies is sent once on the next attempt (resumed between: %p)",
  async (resumed) => {
    const f = await fixture("merge_queue");
    try {
      const post = f.tracker.postProgress.bind(f.tracker);
      let failures = 0;
      f.tracker.postProgress = async (update, options) => {
        if (update.body === REFUSAL && failures++ === 0) throw new Error("Linear returned 503");
        return post(update, options);
      };
      await f.stop();
      await f.deliver("Rename the helper");
      expect(await f.row()).toMatchObject({ handled: 0, attempts: 1 });
      expect(refusals(f)).toEqual([]);
      expect(await refusalRow(f.db, "dead")).toEqual([{ status: "dead", orderingKey: null }]);
      if (resumed) {
        await advanceLinearSessionGeneration(f.db, "session");
        expect((await getLinearSession(f.db, "session"))?.stoppedAt).toBeNull();
      }
      await f.retry();
      expect(await f.row()).toMatchObject({ handled: 1, attempts: 1 });
      expect(failures).toBe(2);
      expect(refusals(f)).toHaveLength(1);
      expect(await refusalRow(f.db)).toEqual([{ status: "sent", orderingKey: null }]);
      expect(await f.state()).toBe("paused");
      expect(await f.resumes()).toEqual([]);
    } finally {
      await f.close();
    }
  },
  20_000,
);

test.each(["blocking", "link"] as const)(
  "a Stop on an item waiting on a sent %s elicitation still delivers the refusal and keeps the question open",
  async (kind) => {
    const f = await fixture("awaiting_input");
    try {
      await f.db.run((q) =>
        insertQuestionRowSteps(q, {
          id: "question-1",
          itemId: f.item.id,
          runId: null,
          sessionId: "session",
          kind,
          reason: "blocking_question",
          body: "Which name?",
          context: null,
          options: null,
          status: "open",
          createdAt: 1,
        }),
      );
      const id = await enqueueOutbox(f.db, {
        target: "linear",
        op: "elicitation",
        orderingKey: "session",
        idempotencyKey: "question:question-1",
        payload: { sessionId: "session", questionId: "question-1", body: "Which name?" },
      });
      await f.db.run((q) =>
        q.exec(q.orm.update(q.t.outbox).set({ status: "sent" }).where(eq(q.t.outbox.id, id))),
      );
      await f.stop();
      await f.deliver("Rename the helper");
      expect(await f.row()).toMatchObject({ handled: 1, attempts: 0 });
      expect(refusals(f)).toHaveLength(1);
      const open = await f.db.run((q) =>
        q.one(
          q.orm
            .select({ status: q.t.question.status })
            .from(q.t.question)
            .where(eq(q.t.question.id, "question-1")),
        ),
      );
      expect(open?.status).toBe("open");
      expect(await f.state()).toBe("paused");
      expect(await f.resumes()).toEqual([]);
    } finally {
      await f.close();
    }
  },
  20_000,
);

test("a prompt created before a Stop is refused after the item was resumed", async () => {
  const f = await fixture("merge_queue");
  try {
    await f.stop();
    await advanceLinearSessionGeneration(f.db, "session");
    await f.deliver("Rename the helper");
    expect(await f.row()).toMatchObject({ handled: 1, attempts: 0 });
    expect(refusals(f)).toHaveLength(1);
    expect(await f.resumes()).toEqual([]);
  } finally {
    await f.close();
  }
}, 20_000);

test("the same text sent again does not mark a prompt handled while its refusal is unsent", async () => {
  const f = await fixture("merge_queue");
  try {
    const post = f.tracker.postProgress.bind(f.tracker);
    let failures = 0;
    f.tracker.postProgress = async (update, options) => {
      if (update.body === REFUSAL && failures++ === 0) throw new Error("Linear returned 503");
      return post(update, options);
    };
    await f.stop();
    await f.deliver("Rename the helper");
    await refusalRow(f.db, "dead");
    await f.commit("a2", "Rename the helper");
    await f.retry();
    expect(await f.row()).toMatchObject({ handled: 1 });
    expect(await refusalRow(f.db)).toEqual([{ status: "sent", orderingKey: null }]);
    expect(refusals(f)).toHaveLength(1);
  } finally {
    await f.close();
  }
}, 20_000);
