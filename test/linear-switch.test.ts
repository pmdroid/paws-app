import { afterEach, expect, test } from "bun:test";
import {
  effectiveLinearPluginPathSteps,
  getWorkItemSteps,
  LINEAR_PATH_ROLLBACK_MS,
  setLinearPathDefaultSteps,
  setLinearPluginPathSteps,
  type Db,
} from "../src/db";
import {
  gateLinearSource,
  isLinearSourceInstance,
  manageLinearPluginPath,
  type LinearSource,
} from "../src/linear";
import type { IssueProvider, IssueSourceContext } from "../src/plugins";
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

function put(body: unknown) {
  return new Request("http://127.0.0.1/api/settings/linear-path", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const read = () => new Request("http://127.0.0.1/api/settings/linear-path");

test("a workspace with no choice of its own follows the default, and the Linear plugin is the default", async () => {
  const db = await store();
  expect(await db.run((q) => effectiveLinearPluginPathSteps(q, "ws-1"))).toMatchObject({
    mode: "plugin",
    override: null,
  });
  await db.transaction((q) =>
    setLinearPluginPathSteps(q, {
      workspaceId: "ws-2",
      mode: "builtin",
      changedBy: "user-1",
      now: NOW,
    }),
  );
  expect((await db.run((q) => effectiveLinearPluginPathSteps(q, "ws-1"))).mode).toBe("plugin");
  expect((await db.run((q) => effectiveLinearPluginPathSteps(q, "ws-2"))).mode).toBe("builtin");
  await db.transaction((q) =>
    setLinearPathDefaultSteps(q, { mode: "builtin", changedBy: "user-1", now: NOW }),
  );
  expect((await db.run((q) => effectiveLinearPluginPathSteps(q, "ws-1"))).mode).toBe("builtin");
});

test("the switch of every workspace waits for the plugin path and keeps the old path two weeks", async () => {
  const db = await store();
  await db.transaction((q) =>
    setLinearPathDefaultSteps(q, { mode: "builtin", changedBy: "user-1", now: NOW - 1 }),
  );
  const options = { store: db, workspaceId: "ws-1", userId: "user-1", now: () => NOW };
  const refused = await manageLinearPluginPath(put({ default: "plugin" }), {
    ...options,
    pluginReady: false,
  });
  expect(refused.status).toBe(409);
  expect((await db.run((q) => effectiveLinearPluginPathSteps(q, "ws-1"))).mode).toBe("builtin");

  const switched = await manageLinearPluginPath(put({ default: "plugin" }), {
    ...options,
    pluginReady: true,
  });
  expect(switched.status).toBe(200);
  expect(await switched.json()).toMatchObject({
    mode: "plugin",
    override: null,
    default: { mode: "plugin", changedBy: "user-1", changedAt: NOW },
    rollbackUntil: NOW + LINEAR_PATH_ROLLBACK_MS,
    rollbackOpen: true,
  });
  expect((await db.run((q) => effectiveLinearPluginPathSteps(q, "ws-2"))).mode).toBe("plugin");

  const back = await manageLinearPluginPath(put({ mode: "builtin" }), {
    ...options,
    pluginReady: true,
  });
  expect(await back.json()).toMatchObject({ mode: "builtin", override: "builtin" });
  const again = await manageLinearPluginPath(put({ mode: "default" }), {
    ...options,
    pluginReady: true,
  });
  expect(await again.json()).toMatchObject({ mode: "plugin", override: null });

  const later = await manageLinearPluginPath(read(), {
    ...options,
    pluginReady: true,
    now: () => NOW + LINEAR_PATH_ROLLBACK_MS + 1,
  });
  expect(await later.json()).toMatchObject({ rollbackOpen: false });
  expect(
    await sqlRows(
      db,
      "SELECT action, subject FROM workspace_access_audit WHERE workspace_id = 'ws-1' ORDER BY created_at, action",
    ),
  ).toEqual(
    expect.arrayContaining([
      { action: "linear.path.default_changed", subject: "plugin" },
      { action: "linear.path.changed", subject: "builtin" },
      { action: "linear.path.changed", subject: "default" },
    ]),
  );
});

test("the setting refuses a default of default and a mode beside a default", async () => {
  const db = await store();
  const options = {
    store: db,
    workspaceId: "ws-1",
    userId: "user-1",
    pluginReady: true,
    now: () => NOW,
  };
  expect((await manageLinearPluginPath(put({ default: "default" }), options)).status).toBe(400);
  expect(
    (await manageLinearPluginPath(put({ default: "watch", mode: "watch" }), options)).status,
  ).toBe(400);
});

test("the Linear plugin reads nothing for a workspace that is not on the plugin path", async () => {
  const polled: (string | null)[] = [];
  const provider = {
    poll: async (cursor: string | null) => {
      polled.push(cursor);
      return { events: [], cursor: "next" };
    },
  } as unknown as IssueProvider;
  const source = { provider: () => provider } as unknown as LinearSource;
  let onPlugin = false;
  const gated = gateLinearSource(source, async (workspaceId) => {
    expect(workspaceId).toBe("ws-1");
    return onPlugin;
  });
  const context = { install: { workspaceId: "ws-1" } } as unknown as IssueSourceContext;
  expect(await gated.provider(context).poll("kept")).toEqual({ events: [], cursor: "kept" });
  expect(polled).toEqual([]);
  onPlugin = true;
  expect(await gated.provider(context).poll("kept")).toEqual({ events: [], cursor: "next" });
  expect(polled).toEqual(["kept"]);
  expect(isLinearSourceInstance("linear")).toBe(true);
  expect(isLinearSourceInstance("linear-ab12cd34")).toBe(true);
  expect(isLinearSourceInstance("github")).toBe(false);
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
