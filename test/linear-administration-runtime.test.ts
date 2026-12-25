import { afterEach, expect, test } from "bun:test";
import { count, sql } from "drizzle-orm";
import { createHmac } from "node:crypto";
import { join } from "node:path";
import { CommandBus, FakeClock } from "../src/core";
import {
  bindLinearSessionTask,
  copyLinearStateToPluginSteps,
  enqueueOutbox,
  getLinearSession,
  getLinearSessionAccess,
  getOutboxSteps,
  getWorkItem,
  hasLinearNotification,
  isLinearAppRevoked,
  listOutbox,
  openPawsStore,
  OutboxDispatcher,
  recordLinearInstallation,
} from "../src/db";
import { intakeDelegatedIssue } from "../src/intake";
import { createLinearReconnect } from "../src/onboarding";
import {
  createFakeTracker,
  createInboxStore,
  openLinear,
  parseAgentEvent,
  writeStoredToken,
} from "../src/linear";
import { deliverLinearOutbox, handleLinearAdministration } from "../src/loop";
import { startServer } from "../src/server";
import { tempHome, migratedHome } from "./helpers";
import { copyMigratedPglite, sqlRun, tempStore } from "./pglite";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const scope = { organizationId: "org", oauthClientId: "client", appUserId: "app" };
const secret = "fake-webhook-secret";

async function fixture(token = true, children = false, onDisk = false) {
  const home = tempHome();
  const pgliteDir = join(home, "pglite");
  let database: { close(): Promise<void> };
  let db: Awaited<ReturnType<typeof openPawsStore>>["store"];
  if (onDisk) {
    await copyMigratedPglite(pgliteDir);
    const opened = await openPawsStore({ url: null, pgliteDir });
    database = opened;
    db = opened.store;
  } else {
    const pooled = await tempStore();
    database = pooled;
    db = pooled.db;
  }
  let closed: Promise<void> | undefined;
  const close = () => (closed ??= database.close());
  cleanup.push(close);
  const tracker = createFakeTracker([
    {
      linearIssueId: "issue",
      identifier: "ENG-1",
      title: "Task",
      description: null,
      subIssues: children
        ? [
            { linearIssueId: "first", identifier: "ENG-2", title: "First child" },
            { linearIssueId: "second", identifier: "ENG-3", title: "Second child" },
          ]
        : [],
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
  await sqlRun(
    db,
    `INSERT INTO workspace (id, linear_organization_id, name, created_at) VALUES ('ws', 'org', 'Org', 1)`,
  );
  await db.transaction((q) => copyLinearStateToPluginSteps(q, "ws", 1));
  const bus = new CommandBus();
  const owned = new AbortController();
  const notifications: string[] = [];
  const interrupted: string[] = [];
  const cleanupFailure: { sessionId: string | null } = { sessionId: null };
  bus.subscribe((command) => {
    notifications.push(command.itemId);
    owned.abort(new Error("Cancelled"));
  });
  if (token)
    await writeStoredToken(db, join(home, "secrets"), {
      accessToken: "fake-old-access",
      refreshToken: "fake-old-refresh",
      expiresAtMs: Date.now() + 600_000,
      actor: "app",
      scope: "read,write",
    });
  const requests: string[] = [];
  const active = Promise.withResolvers<void>();
  const opened = await openLinear({
    db,
    store: db,
    secretsDir: join(home, "secrets"),
    env: { LINEAR_CLIENT_ID: "client", LINEAR_APP_USER_ID: "app" },
    isAuthorized: async () => !(await isLinearAppRevoked(db, scope)),
    beforeEvent: async (event) =>
      !(await handleLinearAdministration(db, event, {
        ...scope,
        revalidate: async () => {},
        notify: (command) => bus.emit(command),
        interrupt: async (sessionId) => {
          interrupted.push(sessionId);
          if (cleanupFailure.sessionId === sessionId) throw new Error("Owned cleanup failed");
        },
      })),
    fetch: async (_url, init) => {
      const data = JSON.parse(String(init?.body));
      if (String(data.query).includes("agentSessionUpdate"))
        return Response.json({
          data: { agentSessionUpdate: { success: true, agentSession: { id: data.variables.id } } },
        });
      const body = data.variables.input.content.body;
      requests.push(body);
      if (body === "Working") {
        active.resolve();
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          });
        });
      }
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
  const dispatcher = new OutboxDispatcher(db, new FakeClock(Date.now() + 10_000));
  dispatcher.setHandler((message, context) =>
    deliverLinearOutbox(message, opened.tracker!, async () => {}, context),
  );
  const post = async (body: object, delivery: string = crypto.randomUUID()) => {
    const raw = JSON.stringify({ ...body, webhookTimestamp: Date.now() });
    return fetch(new URL("/webhooks/linear", server.url), {
      method: "POST",
      headers: {
        "linear-delivery": delivery,
        "linear-signature": createHmac("sha256", secret).update(raw).digest("hex"),
      },
      body: raw,
    });
  };
  return {
    db,
    pgliteDir,
    close,
    home,
    opened,
    task,
    owned,
    dispatcher,
    requests,
    active,
    post,
    notifications,
    interrupted,
    cleanupFailure,
  };
}

function revoked() {
  return { ...scope, type: "OAuthApp", action: "revoked", createdAt: new Date().toISOString() };
}

test("one session cleanup failure still interrupts every session and remains retryable", async () => {
  const f = await fixture(false);
  await recordLinearInstallation(f.db, {
    ...scope,
    sessionId: "session-two",
    teamId: "team",
    observedAtMs: 1,
  });
  f.cleanupFailure.sessionId = "session";
  const event = revoked();
  expect((await f.post(event, "cleanup-revocation")).status).toBe(200);
  for (let i = 0; i < 100 && f.interrupted.length < 2; i++) await Bun.sleep(5);
  expect(f.interrupted).toEqual(["session", "session-two"]);
  expect(await createInboxStore(f.db).listUnhandled()).toHaveLength(1);
  expect(await getLinearSessionAccess(f.db, "session-two")).toBe("revoked");
  expect((await getLinearSession(f.db, "session-two"))?.generation).toBe(1);
  f.cleanupFailure.sessionId = null;
  expect((await f.post(event, "cleanup-revocation")).status).toBe(200);
  for (let i = 0; i < 100 && (await createInboxStore(f.db).listUnhandled()).length > 0; i++)
    await Bun.sleep(5);
  expect(await createInboxStore(f.db).listUnhandled()).toEqual([]);
  expect(f.interrupted).toEqual(["session", "session-two", "session", "session-two"]);
  expect((await getLinearSession(f.db, "session-two"))?.generation).toBe(1);
});

test("a rejected second-child cancellation rolls back signed revocation before notifying owned writers", async () => {
  const f = await fixture(true, true);
  const second = f.task.items.find((item) => item.linearIssueId === "second")!;
  await f.db.run((q) =>
    q.exec(
      q.orm.execute(
        sql`CREATE FUNCTION reject_second_cancel() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'Second child cannot cancel'; END $$ LANGUAGE plpgsql`,
      ),
    ),
  );
  await f.db.run((q) =>
    q.exec(
      q.orm.execute(
        sql.raw(
          `CREATE TRIGGER reject_second_cancel BEFORE UPDATE OF state ON work_item FOR EACH ROW WHEN (NEW.id = '${second.id}' AND NEW.state = 'cancelled') EXECUTE FUNCTION reject_second_cancel()`,
        ),
      ),
    ),
  );
  const original = await Promise.all(
    f.task.items.map(async (item) => (await getWorkItem(f.db, item.id))?.state),
  );
  const event = revoked();
  expect((await f.post(event, "atomic-revocation")).status).toBe(200);
  expect(await createInboxStore(f.db).listUnhandled()).toHaveLength(1);
  expect(
    await Promise.all(f.task.items.map(async (item) => (await getWorkItem(f.db, item.id))?.state)),
  ).toEqual(original);
  expect((await getLinearSession(f.db, "session"))?.generation).toBe(0);
  expect((await getLinearSession(f.db, "session"))?.stoppedAt).toBeNull();
  expect(await getLinearSessionAccess(f.db, "session")).toBe("allowed");
  expect(
    await f.db.run((q) => q.one(q.orm.select({ n: count() }).from(q.t.linearAccessEvent))),
  ).toEqual({ n: 0 });
  expect(
    await f.db.run((q) => q.one(q.orm.select({ n: count() }).from(q.t.linearAppRevocation))),
  ).toEqual({ n: 0 });
  expect(await listOutbox(f.db, "session")).toEqual([]);
  expect(f.notifications).toEqual([]);
  expect(f.interrupted).toEqual([]);
  expect(f.owned.signal.aborted).toBe(false);
  await f.db.run((q) => q.exec(q.orm.execute(sql`DROP TRIGGER reject_second_cancel ON work_item`)));
  expect((await f.post(event, "atomic-revocation")).status).toBe(200);
  for (let i = 0; i < 100 && (await createInboxStore(f.db).listUnhandled()).length > 0; i++)
    await Bun.sleep(5);
  expect(await createInboxStore(f.db).listUnhandled()).toEqual([]);
  expect(
    await Promise.all(f.task.items.map(async (item) => (await getWorkItem(f.db, item.id))?.state)),
  ).toEqual(["cancelled", "cancelled"]);
  expect(f.notifications).toEqual(f.task.items.map((item) => item.id));
  expect(f.interrupted).toEqual(["session"]);
  expect(f.owned.signal.aborted).toBe(true);
  expect(await getLinearSessionAccess(f.db, "session")).toBe("revoked");
  expect((await listOutbox(f.db, "session")).every((row) => row.status === "dropped")).toBe(true);
});

test("signed revocation stops owned work and fences active, queued and delayed responses across verified reconnect", async () => {
  const f = await fixture(true, false, true);
  const progress = await enqueueOutbox(f.db, {
    target: "linear",
    op: "activity",
    orderingKey: "session",
    idempotencyKey: "progress",
    payload: { sessionId: "session", kind: "thought", body: "Working" },
  });
  await f.dispatcher.tick();
  await f.active.promise;
  expect((await f.post(revoked())).status).toBe(200);
  expect(await getLinearSessionAccess(f.db, "session")).toBe("revoked");
  expect((await getWorkItem(f.db, f.task.items[0]!.id))?.state).toBe("cancelled");
  expect(f.owned.signal.aborted).toBe(true);
  expect((await listOutbox(f.db, "session")).every((row) => row.status === "dropped")).toBe(true);
  await f.dispatcher.tick();
  await f.dispatcher.idle();
  expect((await f.db.run((q) => getOutboxSteps(q, progress)))?.status).toBe("dropped");
  const late = await enqueueOutbox(f.db, {
    target: "linear",
    op: "activity",
    orderingKey: "session",
    delivery: "stop",
    idempotencyKey: "late",
    payload: { sessionId: "session", kind: "response", body: "Stale cancellation" },
  });
  const reconnect = await createLinearReconnect({
    now: () => Date.now() + 1000,
    fetch: async () =>
      Response.json({ data: { viewer: { id: "app", app: true, organization: { id: "org" } } } }),
  })(f.db, f.home);
  expect(
    await reconnect.complete({
      clientId: "client",
      token: {
        accessToken: "fake-new-access",
        refreshToken: "fake-new-refresh",
        expiresAtMs: Date.now() + 600_000,
        scope: "read,write",
        actor: "app",
      },
    }),
  ).toBe(true);
  expect((await f.db.run((q) => getOutboxSteps(q, late)))?.status).toBe("dropped");
  await f.close();
  const reopened = await openPawsStore({ url: null, pgliteDir: f.pgliteDir });
  cleanup.push(() => reopened.close());
  const recovered = new OutboxDispatcher(reopened.store, new FakeClock(Date.now() + 10_000));
  recovered.setHandler((message, context) =>
    deliverLinearOutbox(message, f.opened.tracker!, async () => {}, context),
  );
  expect(await recovered.tick()).toEqual([]);
  await recovered.idle();
  expect(f.requests).toEqual(["Working"]);
});

test("signed revocation is persisted and stops queued work even without a stored Linear credential", async () => {
  const f = await fixture(false);
  expect(f.opened.tracker).toBeNull();
  expect((await f.post(revoked())).status).toBe(200);
  expect(await getLinearSessionAccess(f.db, "session")).toBe("revoked");
  expect(f.owned.signal.aborted).toBe(true);
  expect(f.requests).toEqual([]);
});

test("team removal keeps the authorized stopped response while human unassignment does not revoke credentials", async () => {
  const f = await fixture();
  expect(
    (
      await f.post({
        ...scope,
        type: "PermissionChange",
        action: "teamAccessChanged",
        createdAt: new Date().toISOString(),
        canAccessAllPublicTeams: false,
        addedTeamIds: [],
        removedTeamIds: ["team"],
      })
    ).status,
  ).toBe(200);
  expect(await getLinearSessionAccess(f.db, "session")).toBe("team_removed");
  expect(await isLinearAppRevoked(f.db, scope)).toBe(false);
  await f.dispatcher.tick();
  await f.dispatcher.idle();
  expect(f.requests).toEqual([
    expect.stringMatching(
      /^Cancelled from Linear\. Branch \S+ has no commits; no PR was opened\. Re-delegate to continue\.$/,
    ),
  ]);
});

test("undelegation cancels every queued task of the issue and stops its session without reading Linear", async () => {
  const f = await fixture(false, true);
  const payload = {
    ...scope,
    type: "AppUserNotification",
    action: "issueUnassignedFromYou",
    createdAt: new Date().toISOString(),
    notification: {
      id: "undelegated",
      type: "issueUnassignedFromYou",
      userId: "app",
      issueId: "issue",
      issue: { id: "issue", teamId: "team" },
    },
  };
  const event = parseAgentEvent(JSON.stringify(payload), "undelegation", Date.now())!;
  const reconciled: string[] = [];
  await handleLinearAdministration(f.db, event, {
    ...scope,
    notify: (command) => f.notifications.push(command.itemId),
    interrupt: async (sessionId) => {
      f.interrupted.push(sessionId);
    },
    reconcile: async (notification) => {
      reconciled.push(notification.issueId);
    },
  });
  expect(
    await Promise.all(f.task.items.map(async (item) => (await getWorkItem(f.db, item.id))?.state)),
  ).toEqual(["cancelled", "cancelled"]);
  expect(f.notifications).toEqual(f.task.items.map((item) => item.id));
  expect(f.interrupted).toEqual(["session"]);
  expect((await getLinearSession(f.db, "session"))?.stoppedAt).not.toBeNull();
  expect(reconciled).toEqual(["issue"]);
});

test("notification dedupe follows successful reconciliation and serializes overlapping delivery IDs", async () => {
  const f = await fixture(false);
  const payload = {
    ...scope,
    type: "AppUserNotification",
    action: "issueNewComment",
    createdAt: new Date().toISOString(),
    notification: {
      id: "notification",
      type: "issueNewComment",
      userId: "app",
      issueId: "issue",
      issue: { id: "issue", teamId: "team" },
    },
  };
  const first = parseAgentEvent(JSON.stringify(payload), "delivery-a", Date.now())!;
  const second = parseAgentEvent(JSON.stringify(payload), "delivery-b", Date.now())!;
  let calls = 0;
  const failed = {
    ...scope,
    notify: () => {},
    reconcile: async () => {
      calls++;
      throw new Error("Retry reconciliation");
    },
  };
  await expect(handleLinearAdministration(f.db, first, failed)).rejects.toThrow(
    "Retry reconciliation",
  );
  expect(
    await hasLinearNotification(f.db, {
      ...scope,
      notificationId: "notification",
      createdAtMs: Date.now(),
    }),
  ).toBe(false);
  const released = Promise.withResolvers<void>();
  const options = {
    ...scope,
    notify: () => {},
    reconcile: async () => {
      calls++;
      await released.promise;
    },
  };
  const a = handleLinearAdministration(f.db, first, options);
  const b = handleLinearAdministration(f.db, second, options);
  released.resolve();
  await Promise.all([a, b]);
  await handleLinearAdministration(f.db, second, options);
  expect(calls).toBe(2);
  expect(await isLinearAppRevoked(f.db, scope)).toBe(false);
  expect((await getWorkItem(f.db, f.task.items[0]!.id))?.state).toBe("queued");
});

test("production disconnected ingress preserves a signed created session across database reopen", async () => {
  const child = Bun.spawn(
    [process.execPath, "test/fixtures/linear-disconnected-ingress.ts", await migratedHome()],
    {
      cwd: new URL("..", import.meta.url).pathname,
      env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect(exitCode).toBe(0);
  expect(stderr).toContain("Linear is not connected");
  expect(JSON.parse(stdout.trim().split("\n").at(-1)!)).toEqual({
    status: 200,
    requests: 0,
    pending: ["disconnected-session"],
  });
});

test("production notification ingress reconciles delegation once without workflow mutation", async () => {
  const child = Bun.spawn(
    [process.execPath, "test/fixtures/linear-notification-ingress.ts", await migratedHome()],
    {
      cwd: new URL("..", import.meta.url).pathname,
      env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
  expect(JSON.parse(stdout.trim().split("\n").at(-1)!)).toEqual({
    statuses: [200, 200],
    state: "cancelled",
    pending: 0,
    sessionReads: 0,
    workflowMutations: 0,
  });
});

test.each(["token", "disconnected"])(
  "production signed Stop before created prevents delayed work with %s",
  async (connection) => {
    const child = Bun.spawn(
      [
        process.execPath,
        "test/fixtures/linear-early-stop-ingress.ts",
        await migratedHome(),
        connection,
      ],
      {
        cwd: new URL("..", import.meta.url).pathname,
        env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(JSON.parse(stdout.trim().split("\n").at(-1)!)).toEqual({
      statuses: [200, 200],
      items: 0,
      pending: 0,
      stopped: true,
      generation: 1,
      apiReads: 0,
      firstAcknowledgements: 0,
    });
  },
);

test.each(["allowed", "denied", "retry"])(
  "production public-team drop revalidates authoritative access: %s",
  async (mode) => {
    const child = Bun.spawn(
      [
        process.execPath,
        "test/fixtures/linear-notification-ingress.ts",
        await migratedHome(),
        mode,
      ],
      {
        cwd: new URL("..", import.meta.url).pathname,
        env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(exitCode).toBe(0);
    if (mode === "retry") expect(stderr).toContain("Temporary offline permission read");
    else expect(stderr).toBe("");
    expect(JSON.parse(stdout.trim().split("\n").at(-1)!)).toEqual({
      statuses: mode === "retry" ? [200, 200] : [200],
      state: mode === "denied" ? "cancelled" : "awaiting_input",
      pending: 0,
      sessionReads: mode === "retry" ? 2 : 1,
      teamReads: mode === "retry" ? 2 : 1,
      workflowMutations: 0,
    });
  },
);

test("production revocation fences zero-item intake across immediate verified reconnect", async () => {
  const child = Bun.spawn(
    [process.execPath, "test/fixtures/linear-revoked-intake-ingress.ts", await migratedHome()],
    {
      cwd: new URL("..", import.meta.url).pathname,
      env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
  expect(JSON.parse(stdout.trim().split("\n").at(-1)!)).toEqual({
    statuses: [200, 200],
    restored: true,
    items: 0,
    pending: 0,
    mutations: [],
    generation: 1,
    stopped: true,
  });
});
