import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { CommandBus } from "../src/core";
import {
  bindLinearSessionTask,
  getLinearSession,
  getWorkItem,
  hasLinearNotification,
  isLinearAppRevoked,
  openPawsStore,
  recordLinearInstallation,
} from "../src/db";
import { intakeDelegatedIssue } from "../src/intake";
import { createFakeTracker, openLinear, parseAgentEvent, writeStoredToken } from "../src/linear";
import { handleLinearAdministration } from "../src/loop";
import { tempHome } from "./helpers";
import { copyMigratedPglite, tempStore } from "./pglite";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const scope = { organizationId: "org", oauthClientId: "client", appUserId: "app" };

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
  return {
    db,
    pgliteDir,
    close,
    home,
    opened,
    task,
    owned,
    requests,
    active,
    notifications,
    interrupted,
    cleanupFailure,
  };
}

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
