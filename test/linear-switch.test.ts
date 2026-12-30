import { afterEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { getWorkItemSteps, setSyncCursor, syncCursor, type Db } from "../src/db";
import { createSourceWebhookRoute } from "../src/source-wiring";
import { receiver } from "./source-context";
import { startWorkFromIssue } from "../src/work-start";
import { sqlRows, sqlRun, tempStore } from "./pglite";

const NOW = Date.parse("2026-12-21T12:00:00.000Z");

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
     VALUES ('ws-1', 'org-1', 'One', 1), ('ws-2', 'org-2', 'Two', 1)`,
  );
  await sqlRun(
    db,
    `INSERT INTO workspace_user (id, linear_user_id, name, email)
     VALUES ('user-1', 'linear-user-1', 'Ada', 'ada@example.com')`,
  );
  await sqlRun(
    db,
    `INSERT INTO workspace_member (workspace_id, user_id, role, source, active, checked_at)
     VALUES ('ws-1', 'user-1', 'admin', 'linear', 1, 1)`,
  );
  return db;
}

const SECRET = "plugin-secret";

function delivery(payload: Record<string, unknown>, secret = SECRET): Request {
  const body = JSON.stringify({ webhookTimestamp: NOW, ...payload });
  return new Request("https://paws.example/webhooks/linear", {
    method: "POST",
    headers: {
      "linear-signature": createHmac("sha256", secret).update(body).digest("hex"),
      "linear-delivery": "delivery-1",
      "content-type": "application/json",
    },
    body,
  });
}

function route(
  plugin: (request: Request, workspaceId: string) => Promise<Response | null>,
  db?: Db,
) {
  return createSourceWebhookRoute({
    source: "linear",
    receive: receiver(SECRET, NOW),
    workspaceFor: async (organizationId) => (organizationId === "org-1" ? "ws-1" : null),
    plugin,
    setCursor: async (name, cursorMs) => {
      if (db) await setSyncCursor(db, name, cursorMs);
    },
    now: () => NOW,
  });
}

async function cursors(db: Db) {
  return {
    webhook: await syncCursor(db, "linear:webhook"),
    session: await syncCursor(db, "linear:webhook-session"),
  };
}

const session = {
  type: "AgentSessionEvent",
  action: "created",
  organizationId: "org-1",
  agentSession: { id: "session-1", issue: { id: "issue-1" } },
};

test("/webhooks/linear hands a signed delivery to the workspace's Linear plugin", async () => {
  const seen: string[] = [];
  const handle = route(async (request, workspaceId) => {
    seen.push(`${workspaceId} ${JSON.parse(await request.text()).agentSession.id}`);
    return new Response(null, { status: 200 });
  });
  expect((await handle(delivery(session))).status).toBe(200);
  expect(seen).toEqual(["ws-1 session-1"]);
});

test("/webhooks/linear refuses an unsigned delivery and waits while the plugin can't take it", async () => {
  let ready = false;
  const handle = route(async () => (ready ? new Response(null, { status: 200 }) : null));
  expect((await handle(delivery(session, "other-secret"))).status).toBe(401);
  const unsigned = delivery(session);
  unsigned.headers.delete("linear-signature");
  expect((await handle(unsigned)).status).toBe(401);
  expect((await handle(delivery({ ...session, organizationId: "org-2" }))).status).toBe(503);
  expect((await handle(delivery(session))).status).toBe(503);
  ready = true;
  expect((await handle(delivery(session))).status).toBe(200);
});

test("a start request becomes started work with the issue as its source, once per key", async () => {
  const db = await store();
  const request = {
    instance: "linear",
    eventKey: "session:s-1:created",
    issue: { provider: "linear", externalId: "issue-1", key: "PAS-1" },
    brief: { key: "PAS-1", title: "Fix the thing", description: "It is broken." },
    owner: { workspaceId: "ws-1", userId: "user-1" },
  };
  expect(await startWorkFromIssue(db, request, { now: () => NOW })).toEqual({ kind: "started" });
  expect(await startWorkFromIssue(db, request, { now: () => NOW })).toEqual({ kind: "started" });
  const items = await sqlRows(db, "SELECT id FROM work_item");
  expect(items).toHaveLength(1);
  const item = await db.run((q) => getWorkItemSteps(q, (items[0] as { id: string }).id));
  expect(item?.state).not.toBe("proposed");
  const refused = await startWorkFromIssue(db, {
    ...request,
    eventKey: "session:s-2:created",
    owner: { workspaceId: "ws-1", userId: "nobody" },
  });
  expect(refused.kind).toBe("refused");
});

test("a verified session delivery records both webhook cursors", async () => {
  const db = await store();
  const handle = route(async () => new Response(null, { status: 200 }), db);
  expect((await handle(delivery(session))).status).toBe(200);
  expect(await cursors(db)).toEqual({ webhook: NOW, session: NOW });
});

test("a verified delivery with no session action records only the webhook cursor", async () => {
  const db = await store();
  const handle = route(async () => new Response(null, { status: 200 }), db);
  await handle(
    delivery({
      type: "Issue",
      action: "update",
      organizationId: "org-1",
      createdAt: new Date(NOW - 1_000).toISOString(),
      data: { id: "issue-1", identifier: "PAS-1" },
    }),
  );
  expect(await cursors(db)).toEqual({ webhook: NOW, session: null });
});

test("a delivery with a bad signature records no webhook cursor", async () => {
  const db = await store();
  const handle = route(async () => new Response(null, { status: 200 }), db);
  expect((await handle(delivery(session, "wrong-secret"))).status).toBe(401);
  expect(await cursors(db)).toEqual({ webhook: null, session: null });
});

test("a delivery for an unknown workspace records no webhook cursor", async () => {
  const db = await store();
  const handle = route(async () => new Response(null, { status: 200 }), db);
  expect((await handle(delivery({ ...session, organizationId: "org-9" }))).status).toBe(503);
  expect(await cursors(db)).toEqual({ webhook: null, session: null });
});

test("a signed delivery to an unrelated instance cannot update the health cursors", async () => {
  const db = await store();
  const handle = route(async () => new Response(null, { status: 404 }), db);
  expect((await handle(delivery(session))).status).toBe(404);
  expect(await cursors(db)).toEqual({ webhook: null, session: null });
});
