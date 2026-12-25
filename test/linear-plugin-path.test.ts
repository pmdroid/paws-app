import { createHmac } from "node:crypto";
import { afterEach, expect, test } from "bun:test";
import {
  claimLinearDeliverySteps,
  type Db,
  linearPluginPathSteps,
  linearWatchSummarySteps,
  recordLinearWatchSteps,
  setLinearPluginPathSteps,
  setSyncCursor,
  syncCursor,
} from "../src/db";
import {
  type AcceptedLinearEvent,
  createLinearPathRouter,
  type LinearPathMode,
  manageLinearPluginPath,
  parseLinearUserChange,
} from "../src/linear";
import { startWorkFromIssue } from "../src/work-start";
import { sqlRows, sqlRun, tempStore } from "./pglite";

const NOW = Date.parse("2026-12-21T12:00:00.000Z");
const SECRET = "fake-linear-webhook-secret";

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function store(): Promise<Db> {
  const { db, close } = await tempStore();
  closers.push(close);
  await sqlRun(
    db,
    `INSERT INTO workspace (id, linear_organization_id, name, created_at)
     VALUES ('ws-1', 'org-1', 'One', 1)`,
  );
  await sqlRun(
    db,
    `INSERT INTO workspace_user (id, linear_user_id, name, email)
     VALUES ('user-1', 'linear-user-1', 'Ada', 'ada@example.com')`,
  );
  return db;
}

function routerFor(
  db: Db,
  plugin?: (request: Request) => Promise<Response>,
  membersChanged?: (event: AcceptedLinearEvent) => Promise<unknown>,
): ReturnType<typeof createLinearPathRouter> {
  return createLinearPathRouter({
    webhookSecret: async () => SECRET,
    now: () => NOW,
    ...(plugin ? { plugin } : {}),
    membersChanged,
    store: {
      modeFor: (organizationId) =>
        db.run(function* (q) {
          if (organizationId === "org-2") return { workspaceId: "ws-2", mode: "builtin" as const };
          if (organizationId !== "org-1") return { workspaceId: null, mode: "builtin" as const };
          const setting = yield* linearPluginPathSteps(q, "ws-1");
          return { workspaceId: "ws-1", mode: setting.mode };
        }),
      claim: (input) => db.transaction((q) => claimLinearDeliverySteps(q, input)),
      record: (input) => db.run((q) => recordLinearWatchSteps(q, input)),
      setCursor: (name, cursorMs) => setSyncCursor(db, name, cursorMs),
    },
  });
}

async function cursors(db: Db) {
  return {
    webhook: await syncCursor(db, "linear:webhook"),
    session: await syncCursor(db, "linear:webhook-session"),
  };
}

function delivery(payload: Record<string, unknown>, deliveryId: string, secret = SECRET) {
  const body = JSON.stringify({ ...payload, webhookTimestamp: NOW });
  return new Request("http://127.0.0.1/webhooks/linear", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "linear-delivery": deliveryId,
      "linear-signature": createHmac("sha256", secret).update(body).digest("hex"),
    },
    body,
  });
}

const at = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();

function sessionEvent(
  action: string,
  sessionId = "session-1",
  extra: Record<string, unknown> = {},
) {
  return {
    type: "AgentSessionEvent",
    action,
    organizationId: "org-1",
    createdAt: at(-1_000),
    agentSession: {
      id: sessionId,
      issue: { id: "issue-1", identifier: "PAS-1" },
      creatorId: "linear-user-1",
      createdAt: at(-1_000),
    },
    ...extra,
  };
}

function prompt(sessionId: string, activityId: string) {
  return sessionEvent("prompted", sessionId, {
    agentActivity: {
      id: activityId,
      createdAt: at(-500),
      content: { type: "prompt", body: "Also update the docs." },
    },
  });
}

function recorder(name: string, seen: string[]) {
  return async (request: Request) => {
    seen.push(`${name}:${request.headers.get("linear-delivery")}`);
    await request.arrayBuffer();
    return Response.json({ ok: true });
  };
}

async function setMode(db: Db, mode: LinearPathMode) {
  await db.run((q) =>
    setLinearPluginPathSteps(q, { workspaceId: "ws-1", mode, changedBy: null, now: NOW }),
  );
}

test("a workspace with no setting stays on the old path", async () => {
  const db = await store();
  expect(await db.run((q) => linearPluginPathSteps(q, "ws-1"))).toEqual({
    mode: "builtin",
    changedBy: null,
    changedAt: null,
  });
  const seen: string[] = [];
  const router = routerFor(db, recorder("plugin", seen));
  const response = await router.route(
    delivery(sessionEvent("created"), "d-1"),
    recorder("old", seen),
  );
  expect(response.status).toBe(200);
  expect(seen).toEqual(["old:d-1"]);
});

test("the plugin mode sends deliveries to the plugin path only when it is ready", async () => {
  const db = await store();
  await setMode(db, "plugin");
  const seen: string[] = [];
  await routerFor(db).route(delivery(sessionEvent("created", "s-a"), "d-1"), recorder("old", seen));
  await routerFor(db, recorder("plugin", seen)).route(
    delivery(sessionEvent("created", "s-b"), "d-2"),
    recorder("old", seen),
  );
  expect(seen).toEqual(["old:d-1", "plugin:d-2"]);
});

test("a redelivery goes to the path that took the first delivery after a flip", async () => {
  const db = await store();
  const seen: string[] = [];
  const router = routerFor(db, recorder("plugin", seen));
  await router.route(delivery(sessionEvent("created"), "d-1"), recorder("old", seen));
  await setMode(db, "plugin");
  await router.route(delivery(sessionEvent("created"), "d-1-again"), recorder("old", seen));
  expect(seen).toEqual(["old:d-1", "old:d-1-again"]);
});

test("a session started on one path keeps it when the switch flips mid-session", async () => {
  const db = await store();
  const seen: string[] = [];
  const router = routerFor(db, recorder("plugin", seen));
  await router.route(delivery(sessionEvent("created", "s-old"), "d-1"), recorder("old", seen));
  await setMode(db, "plugin");
  await router.route(delivery(prompt("s-old", "a-1"), "d-2"), recorder("old", seen));
  await router.route(delivery(sessionEvent("created", "s-new"), "d-3"), recorder("old", seen));
  await setMode(db, "builtin");
  await router.route(delivery(prompt("s-new", "a-2"), "d-4"), recorder("old", seen));
  expect(seen).toEqual(["old:d-1", "old:d-2", "plugin:d-3", "plugin:d-4"]);
});

test("an unverified delivery goes to the old handler, which refuses it, and claims nothing", async () => {
  const db = await store();
  await setMode(db, "plugin");
  const seen: string[] = [];
  const router = routerFor(db, recorder("plugin", seen));
  const refuse = async (request: Request) => {
    seen.push(`old:${request.headers.get("linear-delivery")}`);
    return Response.json({ ok: false }, { status: 401 });
  };
  const response = await router.route(
    delivery(sessionEvent("created"), "d-1", "wrong-secret"),
    refuse,
  );
  expect(response.status).toBe(401);
  expect(seen).toEqual(["old:d-1"]);
  expect(await sqlRows(db, "SELECT dedupe_key FROM linear_delivery_route")).toEqual([]);
});

test("a member change is reported once for a verified delivery the plugin takes", async () => {
  const db = await store();
  const change = (deliveryId: string, secret?: string) =>
    delivery(
      {
        type: "User",
        action: "remove",
        organizationId: "org-1",
        createdAt: at(-1_000),
        data: { id: "linear-user-1", active: false },
      },
      deliveryId,
      secret,
    );
  const seen: string[] = [];
  const router = routerFor(db, recorder("plugin", seen), async (event) => {
    seen.push(`member:${parseLinearUserChange(event)?.userId}`);
  });
  await setMode(db, "builtin");
  await router.route(change("d-1"), recorder("old", seen));
  expect(seen).toEqual(["old:d-1"]);
  await setMode(db, "plugin");
  await router.route(change("d-2"), recorder("old", seen));
  await router.route(change("d-3", "wrong-secret"), recorder("old", seen));
  expect(seen).toEqual(["old:d-1", "member:linear-user-1", "plugin:d-2", "old:d-3"]);
});

test("a verified session delivery taken by the plugin path records both webhook cursors", async () => {
  const db = await store();
  await setMode(db, "plugin");
  const seen: string[] = [];
  const response = await routerFor(db, recorder("plugin", seen)).route(
    delivery(sessionEvent("created"), "d-1"),
    recorder("old", seen),
  );
  expect(response.status).toBe(200);
  expect(seen).toEqual(["plugin:d-1"]);
  expect(await cursors(db)).toEqual({ webhook: NOW, session: NOW });
});

test("a verified delivery with no session action taken by the plugin path records only the webhook cursor", async () => {
  const db = await store();
  await setMode(db, "plugin");
  const seen: string[] = [];
  await routerFor(db, recorder("plugin", seen)).route(
    delivery(
      {
        type: "Issue",
        action: "update",
        organizationId: "org-1",
        createdAt: at(-1_000),
        data: { id: "issue-1", identifier: "PAS-1" },
      },
      "d-1",
    ),
    recorder("old", seen),
  );
  expect(seen).toEqual(["plugin:d-1"]);
  expect(await cursors(db)).toEqual({ webhook: NOW, session: null });
});

test("a delivery with a bad signature records no webhook cursor", async () => {
  const db = await store();
  await setMode(db, "plugin");
  await routerFor(db, recorder("plugin", [])).route(
    delivery(sessionEvent("created"), "d-1", "wrong-secret"),
    async () => Response.json({ ok: false }, { status: 401 }),
  );
  expect(await cursors(db)).toEqual({ webhook: null, session: null });
});

test("a plugin-only router that refuses a delivery records no webhook cursor", async () => {
  const db = await store();
  const router = createLinearPathRouter({
    pluginOnly: true,
    webhookSecret: async () => SECRET,
    now: () => NOW,
    plugin: recorder("plugin", []),
    store: {
      modeFor: async () => ({ workspaceId: "ws-1", mode: "builtin" }),
      claim: async (input) => input.path,
      record: async () => {},
      setCursor: (name, cursorMs) => setSyncCursor(db, name, cursorMs),
    },
  });
  const response = await router.route(
    delivery(sessionEvent("created"), "d-1"),
    recorder("old", []),
  );
  expect(response.status).toBe(503);
  expect(await cursors(db)).toEqual({ webhook: null, session: null });
});

test("the old handler reads the same body the router verified", async () => {
  const db = await store();
  const request = delivery(sessionEvent("created"), "d-1");
  const sent = await request.clone().text();
  let read = "";
  await routerFor(db).route(request, async (replayed) => {
    read = await replayed.text();
    return Response.json({ ok: true });
  });
  expect(read).toBe(sent);
});

test("watch mode acts on the old path and records the plugin's reading beside it", async () => {
  const db = await store();
  await setMode(db, "watch");
  const seen: string[] = [];
  const router = routerFor(db, recorder("plugin", seen));
  await router.route(delivery(sessionEvent("created"), "d-1"), recorder("old", seen));
  await router.route(
    delivery(
      {
        type: "Issue",
        action: "update",
        organizationId: "org-1",
        createdAt: at(-1_000),
        data: {
          id: "issue-1",
          identifier: "PAS-1",
          updatedAt: at(-1_000),
          completedAt: at(-1_000),
          state: { id: "state-done", type: "completed", name: "Done" },
        },
        updatedFrom: { stateId: "state-todo", completedAt: null },
      },
      "d-2",
    ),
    recorder("old", seen),
  );
  await router.settled();
  expect(seen).toEqual(["old:d-1", "old:d-2"]);
  const summary = await db.run((q) =>
    linearWatchSummarySteps(q, { workspaceId: "ws-1", sinceMs: NOW - 60_000 }),
  );
  expect(summary.compared).toBe(2);
  expect(summary.matched).toBe(1);
  expect(summary.differences).toHaveLength(1);
  expect(summary.differences[0]!.differences.join(" ")).toContain("old path");
});

test("a watch record is kept once per delivery", async () => {
  const db = await store();
  const input = {
    workspaceId: "ws-1",
    dedupeKey: "delivery:d-1",
    deliveryId: "d-1",
    receivedAt: NOW,
    builtin: [],
    plugin: [],
    matches: true,
    differences: [],
  };
  await db.run((q) => recordLinearWatchSteps(q, input));
  await db.run((q) => recordLinearWatchSteps(q, { ...input, matches: false }));
  const summary = await db.run((q) =>
    linearWatchSummarySteps(q, { workspaceId: "ws-1", sinceMs: 0 }),
  );
  expect(summary).toMatchObject({ compared: 1, matched: 1, differences: [] });
});

function settingsRequest(method: string, body?: unknown) {
  return new Request("http://127.0.0.1/api/settings/linear-path", {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

test("the setting refuses the plugin mode until the plugin path is ready", async () => {
  const db = await store();
  const options = { store: db, workspaceId: "ws-1", userId: "user-1", now: () => NOW };
  const refused = await manageLinearPluginPath(settingsRequest("PUT", { mode: "plugin" }), {
    ...options,
    pluginReady: false,
  });
  expect(refused.status).toBe(409);
  const watched = await manageLinearPluginPath(settingsRequest("PUT", { mode: "watch" }), {
    ...options,
    pluginReady: false,
  });
  expect(watched.status).toBe(200);
  expect(await watched.json()).toMatchObject({ mode: "watch", changedBy: "user-1" });
  const bad = await manageLinearPluginPath(settingsRequest("PUT", { mode: "everything" }), {
    ...options,
    pluginReady: true,
  });
  expect(bad.status).toBe(400);
  const read = await manageLinearPluginPath(settingsRequest("GET"), {
    ...options,
    pluginReady: false,
  });
  const body = (await read.json()) as Record<string, unknown>;
  expect(body).toMatchObject({ mode: "watch", pluginReady: false });
  expect((body["parity"] as { lines: number }).lines).toBeGreaterThan(0);
  const audit = await sqlRows(
    db,
    "SELECT action, subject FROM workspace_access_audit WHERE workspace_id = 'ws-1'",
  );
  expect(audit).toEqual([{ action: "linear.path.changed", subject: "watch" }]);
});

test("switching to the plugin path copies the Linear state again first", async () => {
  const db = await store();
  const response = await manageLinearPluginPath(settingsRequest("PUT", { mode: "plugin" }), {
    store: db,
    workspaceId: "ws-1",
    userId: "user-1",
    pluginReady: true,
    now: () => NOW,
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ mode: "plugin" });
});

const closed = {
  type: "Issue",
  action: "update",
  organizationId: "org-1",
  data: { id: "issue-1", state: { type: "completed" }, completedAt: at(0), updatedAt: at(0) },
};
const stop = sessionEvent("prompted", "session-1", {
  agentActivity: {
    id: "stop-1",
    createdAt: at(0),
    content: { type: "prompt", body: "/paws stop" },
  },
});

test("a restart after rollback keeps comments and closure with running plugin work", async () => {
  const db = await store();
  await sqlRun(
    db,
    `INSERT INTO workspace_member (workspace_id, user_id, role, source, active, checked_at)
     VALUES ('ws-1', 'user-1', 'admin', 'linear', 1, 1)`,
  );
  const seen: string[] = [];
  const send = async (event: Record<string, unknown>, id: string) => {
    const router = routerFor(db, recorder("plugin", seen));
    await router.route(delivery(event, id), recorder("old", seen));
    await router.settled();
  };
  await setMode(db, "plugin");
  await send(sessionEvent("created"), "start");
  expect(
    await startWorkFromIssue(
      db,
      {
        instance: "linear",
        eventKey: "session:session-1:created",
        issue: { provider: "linear", externalId: "issue-1", key: "PAS-1" },
        brief: { key: "PAS-1", title: "Fix the thing", description: "It is broken." },
        owner: { workspaceId: "ws-1", userId: "user-1" },
      },
      { now: () => NOW },
    ),
  ).toEqual({ kind: "started" });
  await setMode(db, "builtin");
  await send(stop, "stop");
  const comment = {
    type: "Comment",
    action: "create",
    organizationId: "org-1",
    createdAt: at(0),
    actor: { id: "linear-user-1", type: "user" },
    data: {
      id: "c1",
      issueId: "issue-1",
      userId: "linear-user-1",
      body: "Keep the name.",
      createdAt: at(0),
      updatedAt: at(0),
    },
  };
  await send(comment, "comment");
  await send(prompt("session-1", "a1"), "answer");
  await setMode(db, "plugin");
  await send(comment, "retry");
  await setMode(db, "watch");
  const waiting = ["awaiting_input", "paused", "recovering", "verifying", "merge_queue"];
  for (const state of waiting) {
    await sqlRun(db, "UPDATE work_item SET state=? WHERE issue_external_id='issue-1'", [state]);
    await send(closed, state);
  }
  await sqlRun(
    db,
    `INSERT INTO workspace (id, linear_organization_id, name, created_at)
     VALUES ('ws-2', 'org-2', 'Two', 1)`,
  );
  await send({ ...closed, organizationId: "org-2" }, "elsewhere");
  await send({ ...closed, data: { ...closed.data, id: "issue-2" } }, "unrelated");
  expect(seen).toEqual([
    "plugin:start",
    "plugin:stop",
    "plugin:comment",
    "plugin:answer",
    "plugin:retry",
    ...waiting.map((state) => "plugin:" + state),
    "old:elsewhere",
    "old:unrelated",
  ]);
});

test("switching to plugins leaves a running builtin issue on its path until merge", async () => {
  const db = await store();
  await sqlRun(
    db,
    `INSERT INTO linear_session (session_id, issue_id, organization_id, created_at)
 VALUES ('session-1','issue-1','org-1',1)`,
  );
  await sqlRun(
    db,
    `INSERT INTO work_item (id, delegation_id, linear_issue_id, linear_identifier, session_key,
       title, state, branch_name, position, created_at, version)
     VALUES ('item-1', 'd-1', 'issue-1', 'PAS-1', 'session-1', 'Fix it', 'running', 'paws/pas-1', 0,1, 2)`,
  );
  const seen: string[] = [];
  const send = (event: Record<string, unknown>, id: string) =>
    routerFor(db, recorder("plugin", seen)).route(delivery(event, id), recorder("old", seen));
  await send(sessionEvent("created"), "start");
  await setMode(db, "plugin");
  await send(stop, "stop");
  await send(closed, "closed");
  await sqlRun(db, "UPDATE work_item SET state='merged' WHERE id='item-1'");
  await send(closed, "closed");
  await send(closed, "later");
  expect(seen).toEqual(["old:start", "old:stop", "old:closed", "old:closed", "plugin:later"]);
});
