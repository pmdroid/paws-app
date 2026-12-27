import { ownAgents } from "./plugin-sources";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAccountManagement } from "../src/account-management";
import { putWorkspaceUser, syncWorkspaceMember, type Db } from "../src/db";
import { startServer } from "../src/server";
import { createWorkspaceAccess, issueWorkspaceSession, WORKSPACE_COOKIE } from "../src/workspace";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture() {
  const { db, close } = await tempStore();
  cleanups.push(close);
  const secretsDir = mkdtempSync(join(tmpdir(), "agent-accounts-"));
  cleanups.push(() => rmSync(secretsDir, { recursive: true, force: true }));
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workspace)
      .values({ id: "workspace", linearOrganizationId: "org", name: "Workspace", createdAt: 0 }),
  );
  await putWorkspaceUser(db, { id: "ada", linearUserId: "ada", name: "Ada", email: "a@x.test" });
  await syncWorkspaceMember(db, {
    workspaceId: "workspace",
    userId: "ada",
    role: "admin",
    active: true,
    teamIds: ["team"],
    now: Date.now(),
  });
  const devices: { id: string; start: boolean }[] = [];
  const agentAccounts = createAccountManagement({
    store: db,
    secretsDir,
    agentAuth: {
      device: async (_workspaceId, id, start) => {
        devices.push({ id, start });
        return { userCode: "USER-CODE", verificationUri: "https://auth.example/device" };
      },
    },
    providers: ownAgents(undefined, async (token) => token === "sk-ant-oat01-good"),
  });
  return { db, devices, agentAccounts };
}

async function serve(
  db: Db,
  agentAccounts: ReturnType<typeof createAccountManagement>,
  runnerControl?: () => Promise<Response | null>,
) {
  const reservation = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = reservation.port!;
  await reservation.stop(true);
  const origin = `http://127.0.0.1:${port}`;
  const access = createWorkspaceAccess({
    store: db,
    publicUrl: origin,
    clientId: "fixture",
    installedOrganization: { id: "org", name: "Workspace" },
    memberships: {
      installation: async () => ({ id: "org", name: "Workspace" }),
      member: async (organizationId, userId) => ({
        organizationId,
        userId,
        active: true,
        guest: false,
        admin: true,
        teamIds: ["team"],
      }),
    },
  });
  const server = startServer({
    port,
    hostname: "127.0.0.1",
    db,
    webhooks: false,
    workspaceAccess: access,
    agentAccounts,
    ...(runnerControl ? { runnerControl } : {}),
  });
  cleanups.push(() => server.stop(true));
  const { token, session } = await issueWorkspaceSession(db, {
    workspaceId: "workspace",
    userId: "ada",
    now: Date.now(),
  });
  return async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${origin}${path}`, {
      method,
      headers: {
        cookie: `${WORKSPACE_COOKIE}=${token}`,
        origin,
        "x-paws-csrf": session.csrfToken,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return {
      status: response.status,
      body: (text.startsWith("{") ? JSON.parse(text) : { text }) as Record<string, unknown>,
    };
  };
}

test("the agent-account API answers without runner control", async () => {
  const { db, devices, agentAccounts } = await fixture();
  const send = await serve(db, agentAccounts);

  const created = await send("POST", "/api/runners/agent-accounts", {
    agent: "codex",
    label: "Codex",
  });
  expect(created).toEqual({
    status: 201,
    body: { id: expect.any(String), agent: "codex", label: "Codex" },
  });
  const claude = await send("POST", "/api/runners/agent-accounts", {
    agent: "claude",
    label: "Claude",
  });
  expect(claude.status).toBe(201);
  const codexId = created.body.id as string;
  const claudeId = claude.body.id as string;

  const listed = await send("GET", "/api/runners/agent-accounts");
  expect(listed.status).toBe(200);
  expect(listed.body.canManage).toBe(true);
  expect((listed.body.accounts as { id: string }[]).map((account) => account.id).sort()).toEqual(
    [codexId, claudeId].sort(),
  );

  expect(
    await send("PUT", "/api/runners/agent-accounts/order", {
      agent: "codex",
      ids: [codexId],
    }),
  ).toEqual({ status: 200, body: { ok: true } });
  expect(
    await send("PUT", `/api/runners/agent-accounts/${codexId}/enabled`, { enabled: false }),
  ).toEqual({ status: 200, body: { ok: true } });
  expect(
    await send("PUT", `/api/runners/agent-accounts/${claudeId}/token`, {
      token: "sk-ant-oat01-good",
    }),
  ).toEqual({ status: 200, body: { ok: true } });
  expect(await send("POST", `/api/runners/agent-accounts/${codexId}/sign-in`)).toEqual({
    status: 400,
    body: {
      error:
        "Codex signs in in the browser. Choose Sign in in Settings › Agent accounts and enter the code shown there.",
    },
  });

  const withoutControl = await send("POST", `/api/runners/agent-accounts/${codexId}/device`);
  const withControl = await (
    await serve(db, agentAccounts, async () => Response.json({ runnerControl: true }))
  )("POST", `/api/runners/agent-accounts/${codexId}/device`);
  expect(withoutControl).toEqual({
    status: 200,
    body: { userCode: "USER-CODE", verificationUri: "https://auth.example/device" },
  });
  expect(withControl).toEqual(withoutControl);
  expect(devices).toEqual([
    { id: codexId, start: true },
    { id: codexId, start: true },
  ]);

  expect(await send("DELETE", `/api/runners/agent-accounts/${claudeId}`)).toEqual({
    status: 200,
    body: { ok: true },
  });

  expect(await send("GET", "/api/runners")).toEqual({
    status: 200,
    body: { runners: [], setupRequired: true, workspaceReady: true },
  });
  expect(await send("GET", "/api/runners/usage")).toEqual({
    status: 404,
    body: { text: "not found" },
  });
});
