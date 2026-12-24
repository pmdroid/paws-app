import { eq } from "drizzle-orm";
import { expect, spyOn, test } from "bun:test";
import { createHmac } from "node:crypto";
import { join } from "node:path";
import { systemClock } from "../src/core";
import { JobLoop, OutboxDispatcher } from "../src/db";
import {
  getLinearSessionGeneration,
  listOutbox,
  ensureLinearSession,
  enqueueOutbox,
  recordLinearInstallation,
  syncSteps,
  type Db,
} from "../src/db";
import {
  createFakeLinearIssueLifecycle,
  createFakeTracker,
  handleLinearWebhook,
  openLinear,
  type AcceptedLinearEvent,
  type TrackerRequestOptions,
} from "../src/linear";
import { attachOrchestrator, LinearTaskAccess } from "../src/loop";
import { ReconciliationAuthorityChangedError } from "../src/intake";
import { tempHome } from "./helpers";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";

async function delayed(release: Promise<void>, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  let onAbort: () => void = () => {};
  try {
    await Promise.race([
      release,
      new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function releaseOutbox(db: Db, status?: string): Promise<void> {
  return seed(db, (q) =>
    q.orm
      .update(q.t.outbox)
      .set({ notBefore: 0 })
      .where(status === undefined ? undefined : eq(q.t.outbox.status, status)),
  );
}

async function handled(db: Db): Promise<number[]> {
  const rows = await db.run((q) =>
    q.all(q.orm.select({ handled: q.t.inboxEvent.handled }).from(q.t.inboxEvent)),
  );
  return rows.map((row) => row.handled);
}

async function fixture(queued = false) {
  const { db, close } = await tempStore();
  const home = tempHome();
  const deadlines: AbortController[] = [];
  const originalTimeout = AbortSignal.timeout;
  const timeout = spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    if (ms !== 10_000) return originalTimeout(ms);
    const controller = new AbortController();
    deadlines.push(controller);
    return controller.signal;
  });
  const sessionStarted = Promise.withResolvers<void>();
  const sessionRelease = Promise.withResolvers<void>();
  const otherStarted = Promise.withResolvers<void>();
  const otherRelease = Promise.withResolvers<void>();
  const teamStarted = Promise.withResolvers<void>();
  const teamRelease = Promise.withResolvers<void>();
  const activityStarted = Promise.withResolvers<AbortSignal>();
  const activityRelease = Promise.withResolvers<void>();
  const requests: string[] = [];
  const sent: { id: string; body: string }[] = [];
  let delaySession = false;
  let delayTeam = false;
  let delayActivity = false;
  let followedUp = 0;
  let followUpOperation: ((event: AcceptedLinearEvent) => Promise<void | boolean>) | undefined;
  let rejectProgress = false;
  let failAcknowledgement = false;
  let gate: LinearTaskAccess;
  let orchestrator: ReturnType<typeof attachOrchestrator>;
  let pending: Promise<void | boolean> | undefined;
  const scope = { organizationId: "org", oauthClientId: "client", appUserId: "app" };
  if (queued)
    await recordLinearInstallation(db, {
      ...scope,
      sessionId: "session",
      teamId: "team",
      observedAtMs: Date.now(),
    });
  const linear = await openLinear({
    db,
    store: db,
    secretsDir: join(home, "secrets"),
    env: { LINEAR_ACCESS_TOKEN: "fixture-token", LINEAR_CLIENT_ID: "client" },
    beforeEvent: (event, ...args: unknown[]) =>
      (
        gate.accept as (
          event: AcceptedLinearEvent,
          options?: TrackerRequestOptions,
        ) => Promise<boolean>
      )(event, args[0] as TrackerRequestOptions | undefined),
    beforeAcknowledgement: queued ? async () => true : undefined,
    progressReporter: (event) => orchestrator.sessionProgressReporter(event, queued),
    followUp: async (event) => {
      if (event.signal === "stop") await orchestrator.onLinearEvent(event);
      else {
        followedUp++;
        await followUpOperation?.(event);
      }
    },
    async fetch(_url, init) {
      const { query, variables } = JSON.parse(String(init?.body));
      const signal = init?.signal;
      requests.push(query);
      if (query.includes("PawsSessionInstallation")) {
        if (delaySession) {
          sessionStarted.resolve();
          await delayed(sessionRelease.promise, signal!);
        }
        return Response.json({
          data: {
            viewer: { id: "app", app: true, organization: { id: "org" } },
            agentSession: {
              id: variables.id,
              appUser: { id: "app", app: true, organization: { id: "org" } },
              issue: { id: "issue", team: { id: "team" } },
            },
          },
        });
      }
      if (query.includes("PawsTeamAccess")) {
        if (delayTeam) {
          teamStarted.resolve();
          await delayed(teamRelease.promise, signal!);
        }
        signal?.throwIfAborted();
        return Response.json({ data: { team: { id: "team" } } });
      }
      if (query.includes("AgentActivityByCallerId"))
        return Response.json({
          data: { agentActivities: { nodes: [], pageInfo: { hasNextPage: false } } },
        });
      if (query.includes("agentActivityCreate(")) {
        if (failAcknowledgement && variables.input.content.body.startsWith("Picked up this issue."))
          return new Response("Temporary outage", { status: 500 });
        if (rejectProgress && variables.input.content.body === "Picked up ENG-1.")
          throw new Error("Progress delivery failed");
        if (variables.input.agentSessionId === "other") {
          otherStarted.resolve();
          await delayed(otherRelease.promise, signal!);
        }
        if (
          delayActivity &&
          variables.input.agentSessionId === "session" &&
          variables.input.content.body === "Picked up this issue."
        ) {
          activityStarted.resolve(signal!);
          await delayed(activityRelease.promise, signal!);
        }
        signal?.throwIfAborted();
        sent.push({ id: variables.input.id, body: variables.input.content.body });
        return Response.json({
          data: {
            agentActivityCreate: { success: true, agentActivity: { id: variables.input.id } },
            agentSessionUpdate: { success: true, agentSession: { id: variables.id } },
          },
        });
      }
      throw new Error("Unexpected Linear request");
    },
  });
  gate = new LinearTaskAccess(db, {
    access: linear.access,
    lifecycle: createFakeLinearIssueLifecycle({
      id: "issue",
      teamId: "team",
      assigneeId: "human",
      delegateId: "app",
      stateType: "started",
    }),
    oauthClientId: "client",
    appUserId: "app",
    stopSession: () => syncSteps(() => {}),
  });
  const outbox = new OutboxDispatcher(db, systemClock);
  orchestrator = attachOrchestrator({
    store: db,
    pawsRoot: home,
    tracker: linear.tracker,
    linearAccess: gate,
    outbox,
    jobs: new JobLoop(db, systemClock),
  });
  const payload: Record<string, unknown> = {
    ...scope,
    type: "AgentSessionEvent",
    action: "created",
    createdAt: new Date().toISOString(),
    webhookTimestamp: Date.now(),
    agentSession: {
      ...scope,
      id: "session",
      creatorId: "human",
      issue: { id: "issue", team: { id: "team" }, identifier: "ENG-1", title: "Early task" },
    },
  };
  return {
    db,
    outbox,
    orchestrator,
    linear,
    deadlines,
    requests,
    sent,
    sessionStarted,
    sessionRelease,
    otherStarted,
    otherRelease,
    teamStarted,
    teamRelease,
    activityStarted,
    activityRelease,
    get followedUp() {
      return followedUp;
    },
    failAcknowledgement(fail: boolean) {
      failAcknowledgement = fail;
    },
    followUp(operation: (event: AcceptedLinearEvent) => Promise<void | boolean>) {
      followUpOperation = operation;
    },
    runFollowUps() {
      const tracker = createFakeTracker([
        {
          linearIssueId: "issue",
          identifier: "ENG-1",
          title: "Early task",
          description: null,
          subIssues: [],
        },
      ]);
      orchestrator.setTracker({
        ...linear.tracker!,
        loadEpic: tracker.loadEpic,
        listDeps: tracker.listDeps,
      });
      followUpOperation = (event) => orchestrator.onLinearEvent(event);
      rejectProgress = true;
    },
    delaySession() {
      delaySession = true;
    },
    async blockOtherSession() {
      await ensureLinearSession(db, { sessionId: "other", issueId: "issue" });
      await recordLinearInstallation(db, {
        ...scope,
        sessionId: "other",
        teamId: "team",
        observedAtMs: Date.now(),
      });
      await enqueueOutbox(db, {
        target: "linear",
        op: "activity",
        orderingKey: "other",
        idempotencyKey: "other",
        payload: { sessionId: "other", kind: "thought", body: "Other session progress" },
      });
      await outbox.tick();
    },
    delayTeam() {
      delayTeam = true;
      payload["agentSession"] = { ...scope, id: "session", creatorId: "human", issueId: "issue" };
    },
    delayActivity() {
      delayActivity = true;
    },
    async releaseHeld() {
      await releaseOutbox(db, "pending");
      await outbox.tick();
    },
    async deliver(action: "created" | "prompted" = "created") {
      const raw = JSON.stringify({
        ...payload,
        action,
        ...(action === "prompted"
          ? { agentActivity: { id: "early", content: { type: "prompt", body: "Make it blue" } } }
          : {}),
      });
      return handleLinearWebhook(
        new Request("http://localhost/webhook", {
          method: "POST",
          body: raw,
          headers: {
            "linear-signature": createHmac("sha256", "secret").update(raw).digest("hex"),
            "linear-delivery": `${action}-delivery`,
          },
        }),
        "secret",
        queued
          ? linear.webhook
          : {
              ...linear.webhook,
              // Why: Deliver end to end through `onEvent`, so the test can await its outcome.
              intake: undefined,
              onEvent(event) {
                pending = Promise.resolve(linear.webhook.onEvent!(event));
                return pending;
              },
            },
      );
    },
    async stop() {
      const event: AcceptedLinearEvent = {
        dedupeKey: "activity:stop",
        deliveryId: "stop-delivery",
        source: "webhook",
        action: "prompted",
        sessionId: "session",
        issueId: "issue",
        activityId: "stop",
        body: null,
        signal: "stop",
        updatedAtMs: Date.now(),
        payload: JSON.stringify({
          organizationId: "org",
          oauthClientId: "client",
          appUserId: "app",
          type: "AgentSessionEvent",
          agentSession: { id: "session", issue: { id: "issue", team: { id: "team" } } },
        }),
      };
      await linear.webhook.onEvent!(event);
    },
    async outcome() {
      return pending?.then(
        () => null,
        (error: unknown) => error,
      );
    },
    async close() {
      sessionRelease.resolve();
      otherRelease.resolve();
      teamRelease.resolve();
      activityRelease.resolve();
      await linear.webhook.intake?.stop();
      await pending?.catch(() => {});
      await orchestrator.shutdown();
      await outbox.idle();
      timeout.mockRestore();
      await close();
    },
  };
}

test("one initial deadline spans authoritative reads and timeout leaves the inbox retryable", async () => {
  const f = await fixture();
  try {
    f.delayTeam();
    expect((await f.deliver()).status).toBe(200);
    await f.teamStarted.promise;
    expect(f.deadlines).toHaveLength(1);
    f.deadlines[0]!.abort(new Error("Initial acknowledgement deadline expired"));
    expect(await f.outcome()).toBeInstanceOf(Error);
    f.teamRelease.resolve();
    expect(f.sent).toEqual([]);
    expect(f.followedUp).toBe(0);
    expect(await handled(f.db)).toEqual([0]);
    await Bun.sleep(0);
    await f.deliver();
    expect(await f.outcome()).toBeNull();
    await f.releaseHeld();
    await f.outbox.idle();
    expect(f.sent).toHaveLength(1);
    expect(f.followedUp).toBe(1);
    expect((await handled(f.db))[0]).toBeGreaterThan(0);
  } finally {
    await f.close();
  }
});

test("a fenced first acknowledgement is dropped once and the inbox event is handled", async () => {
  const f = await fixture(true);
  try {
    await ensureLinearSession(f.db, { sessionId: "session", issueId: "issue" });
    await enqueueOutbox(f.db, {
      target: "linear",
      op: "activity",
      orderingKey: "session",
      idempotencyKey: "terminal",
      payload: { sessionId: "session", kind: "error", body: "Previous terminal response" },
      notBefore: Date.now() + 60_000,
    });
    expect((await f.deliver()).status).toBe(200);
    await f.linear.webhook.intake!.idle();
    expect((await handled(f.db))[0]).toBeGreaterThan(0);
    expect((await listOutbox(f.db, "session")).map(({ status }) => status)).toEqual([
      "pending",
      "dropped",
    ]);
    expect(f.followedUp).toBe(0);
    expect(f.requests).toEqual([]);
  } finally {
    await f.close();
  }
});

test.each([false, true])(
  "a failed acknowledgement retries only if the item is still open (cancelled=%s)",
  async (cancelled) => {
    const f = await fixture(true);
    try {
      f.failAcknowledgement(true);
      expect((await f.deliver()).status).toBe(200);
      await f.linear.webhook.intake!.idle();
      expect(await handled(f.db)).toEqual([0]);
      const [ack] = await listOutbox(f.db, "session");
      expect(ack?.attempts).toBeGreaterThan(0);
      expect(f.followedUp).toBe(0);
      const requestCount = f.requests.length;
      if (cancelled) await f.orchestrator.cancelWebhookIntake("session");
      f.failAcknowledgement(false);
      await releaseOutbox(f.db);
      await seed(f.db, (q) => q.orm.update(q.t.inboxEvent).set({ nextAttemptAt: 0 }));
      f.linear.webhook.intake!.wake();
      await f.linear.webhook.intake!.idle();
      expect((await handled(f.db))[0]).toBeGreaterThan(0);
      if (cancelled) {
        expect(f.requests).toHaveLength(requestCount);
        expect(f.followedUp).toBe(0);
      } else {
        expect(f.followedUp).toBe(1);
        expect(await listOutbox(f.db, "session")).toMatchObject([{ id: ack!.id, status: "sent" }]);
      }
    } finally {
      await f.close();
    }
  },
);

test("intake retries a reconciliation race without posting a failure activity", async () => {
  const f = await fixture(true);
  try {
    f.followUp(async () => {
      if (f.followedUp === 1) throw new ReconciliationAuthorityChangedError();
    });
    expect((await f.deliver()).status).toBe(200);
    await f.linear.webhook.intake!.idle();
    expect(await handled(f.db)).toEqual([0]);
    expect(f.sent.map(({ body }) => body)).toEqual(["Picked up this issue."]);
    await seed(f.db, (q) => q.orm.update(q.t.inboxEvent).set({ nextAttemptAt: 0 }));
    f.linear.webhook.intake!.wake();
    await f.linear.webhook.intake!.idle();
    expect((await handled(f.db))[0]).toBeGreaterThan(0);
    expect(f.followedUp).toBe(2);
    expect(f.sent).toHaveLength(1);
  } finally {
    await f.close();
  }
});

test("a deadline aborts the held acknowledgement transport and its retry keeps the durable UUID", async () => {
  const f = await fixture();
  try {
    f.delayActivity();
    await f.deliver();
    expect(await f.outcome()).toBeNull();
    expect(f.followedUp).toBe(1);
    await f.releaseHeld();
    const signal = await f.activityStarted.promise;
    const original = (await listOutbox(f.db))[0]!;
    f.deadlines[0]!.abort(new Error("Initial acknowledgement deadline expired"));
    expect(signal.aborted).toBe(true);
    f.activityRelease.resolve();
    await f.outbox.idle();
    expect(f.sent).toEqual([]);
    expect((await listOutbox(f.db))[0]?.status).toBe("pending");
    await f.releaseHeld();
    await f.outbox.idle();
    expect(f.sent).toEqual([
      { id: (original.payload as { id: string }).id, body: "Picked up this issue." },
    ]);
    expect(await listOutbox(f.db)).toHaveLength(1);
  } finally {
    await f.close();
  }
});

test("Stop during delayed ingress prevents the first acknowledgement after its deadline is released", async () => {
  const f = await fixture();
  try {
    f.delayTeam();
    await f.deliver();
    await f.teamStarted.promise;
    await f.stop();
    expect(await getLinearSessionGeneration(f.db, "session")).toBe(1);
    f.deadlines[0]!.abort(new Error("Initial acknowledgement deadline expired"));
    f.teamRelease.resolve();
    await f.outcome();
    expect(f.followedUp).toBe(0);
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]?.body).toMatch(/stopp/i);
  } finally {
    await f.close();
  }
});

test("the first-activity deadline does not silence a later intake error", async () => {
  const f = await fixture();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  try {
    f.followUp(async () => {
      started.resolve();
      await release.promise;
      throw new Error("Later intake failed");
    });
    await f.deliver();
    await started.promise;
    expect(f.sent).toHaveLength(0);
    f.deadlines[0]!.abort(new Error("Initial acknowledgement deadline expired"));
    release.resolve();
    await f.outcome();
    expect(f.sent.map((activity) => activity.body)).toEqual([
      "Paws could not start work on this issue. Please retry.",
    ]);
  } finally {
    release.resolve();
    await f.close();
  }
});

test("another session delivery cannot hold the first acknowledgement's intake open", async () => {
  const f = await fixture();
  try {
    await f.blockOtherSession();
    await f.otherStarted.promise;
    let otherSettled = false;
    const others = f.outbox.idle().then(() => {
      otherSettled = true;
    });
    await f.deliver();
    expect(await f.outcome()).toBeNull();
    expect(otherSettled).toBe(false);
    expect(f.followedUp).toBe(1);
    const original = (await listOutbox(f.db, "session"))[0]!;
    expect(original.status).toBe("pending");
    f.otherRelease.resolve();
    await others;
    await f.releaseHeld();
    await f.outbox.idle();
    expect(f.sent.filter((activity) => activity.body === "Picked up this issue.")).toEqual([
      { id: (original.payload as { id: string }).id, body: "Picked up this issue." },
    ]);
  } finally {
    await f.close();
  }
});

test("a signed created acknowledgement bypasses and retains dead public history from a preceding prompt", async () => {
  const f = await fixture();
  try {
    f.runFollowUps();
    expect((await f.deliver("prompted")).status).toBe(200);
    expect(await f.outcome()).toBeNull();
    for (let attempt = 0; attempt < 5; attempt++) {
      await releaseOutbox(f.db);
      await f.outbox.tick();
      await f.outbox.idle();
    }
    const progress = (await listOutbox(f.db, "session")).find(
      (row) => (row.payload as { body: string }).body === "Picked up ENG-1.",
    )!;
    expect(progress.status).toBe("dead");
    expect(f.sent.map((activity) => activity.body)).toEqual(["Received your update."]);
    expect((await f.deliver()).status).toBe(200);
    expect(await f.outcome()).toBeNull();
    await f.releaseHeld();
    await f.outbox.idle();
    expect(f.sent.map((activity) => activity.body)).toEqual([
      "Received your update.",
      "Picked up this issue.",
    ]);
    expect((await listOutbox(f.db, "session")).find((row) => row.id === progress.id)?.status).toBe(
      "dead",
    );
    const acknowledgement = f.sent[1]!;
    await Bun.sleep(0);
    await f.deliver();
    expect(await f.outcome()).toBeNull();
    expect(f.sent.filter((activity) => activity.id === acknowledgement.id)).toEqual([
      acknowledgement,
    ]);
  } finally {
    await f.close();
  }
});

test("Stop aborts a critical first acknowledgement and prevents its later retry", async () => {
  const f = await fixture();
  try {
    f.delayActivity();
    await f.deliver();
    expect(await f.outcome()).toBeNull();
    await f.releaseHeld();
    const signal = await f.activityStarted.promise;
    expect((await listOutbox(f.db, "session"))[0]?.delivery).toBe("critical");
    await f.stop();
    expect(signal.aborted).toBe(true);
    f.activityRelease.resolve();
    await f.outbox.idle();
    await f.outbox.tick();
    await f.outbox.idle();
    expect(await f.db.run((q) => q.all(q.orm.select().from(q.t.workItem)))).toEqual([]);
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]?.body).toMatch(/stopp/i);
    expect((await listOutbox(f.db, "session"))[0]?.status).toBe("dropped");
    await releaseOutbox(f.db);
    await f.outbox.tick();
    await f.outbox.idle();
    expect(f.sent).toHaveLength(1);
  } finally {
    await f.close();
  }
});
