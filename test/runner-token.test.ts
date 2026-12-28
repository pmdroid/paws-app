import { afterEach, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  beginImplementRun,
  bindLinearSessionTask,
  bindWorkItemRepository,
  consumeWorkspaceBootstrap,
  createRunnerEnrollmentSteps,
  insertQueuedItem,
  putWorkspaceUser,
  recordLinearInstallation,
} from "../src/db";
import { recordIssueVmSteps } from "../src/issue-vm";
import { setJournalSink } from "../src/journal";
import { repositorySourceFor } from "../src/local-repositories";
import { openRunnerCoordinator } from "../src/runner-coordinator";
import { openRunnerDaemon } from "../src/runner-daemon";
import {
  RUNNER_IDENTITY_REJECTED,
  RUNNER_REVOKED_FENCED,
  RUNNER_TOKEN_HEADER,
  type RunnerCommandEnvelope,
} from "../src/runner-protocol";
import { startServer } from "../src/server";
import {
  createWorkspaceAccess,
  issueWorkspaceBootstrap,
  issueWorkspaceSession,
  WORKSPACE_COOKIE,
  workspaceId,
  workspaceTokenHash,
  type WorkspaceAccess,
} from "../src/workspace";
import { SERVER_TLS } from "./fixtures/server-tls";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { repositoryBinding } from "./repository-binding";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Sent = {
  token?: string;
  body?: unknown;
  headers?: Record<string, string>;
  method?: string;
};
type Answer = { status: number; body: string };

function send(port: number, path: string, { token, body, headers, method }: Sent = {}) {
  return new Promise<Answer>((resolve, reject) => {
    const bytes = body === undefined ? undefined : JSON.stringify(body);
    const sent = request(
      {
        hostname: "localhost",
        port,
        path,
        ca: SERVER_TLS.cert,
        agent: false,
        method: method ?? (bytes ? "POST" : "GET"),
        headers: {
          ...(bytes ? { "content-type": "application/json" } : {}),
          ...(token ? { [RUNNER_TOKEN_HEADER]: token } : {}),
          ...headers,
        },
      },
      (response) => {
        let text = "";
        response.on("data", (chunk) => (text += chunk));
        response.on("end", () => resolve({ status: response.statusCode ?? 0, body: text }));
        response.on("error", reject);
      },
    );
    sent.on("error", reject);
    sent.end(bytes);
  });
}

// Why: A request whose body never ends stays open until Paws ends it.
function hold(port: number, token: string) {
  const { promise: answered, resolve, reject } = Promise.withResolvers<Answer>();
  const { promise: open, resolve: opened } = Promise.withResolvers<void>();
  const sent = request(
    {
      hostname: "localhost",
      port,
      path: "/v1/heartbeat",
      ca: SERVER_TLS.cert,
      agent: false,
      method: "POST",
      headers: { "content-length": "100", [RUNNER_TOKEN_HEADER]: token },
    },
    (response) => {
      let text = "";
      response.on("data", (chunk) => (text += chunk));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body: text }));
    },
  );
  sent.on("error", reject);
  sent.write("{", () => opened());
  cleanups.push(() => sent.destroy());
  return { open, answered };
}

async function paws() {
  const logged: string[] = [];
  const restore = setJournalSink((line) => logged.push(line));
  const consoles = (["log", "warn", "error"] as const).map((name) =>
    spyOn(console, name).mockImplementation((...values: unknown[]) => {
      logged.push(values.map(String).join(" "));
    }),
  );
  cleanups.push(() => {
    restore();
    for (const spy of consoles) spy.mockRestore();
  });
  const root = mkdtempSync(join(tmpdir(), "paws-runner-token-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const { db, close } = await tempStore();
  cleanups.push(close);
  const now = Date.now();
  const userId = await putWorkspaceUser(db, {
    id: workspaceId(),
    linearUserId: "owner",
    name: "Owner",
    email: "owner@example.invalid",
  });
  const workspace = await consumeWorkspaceBootstrap(db, {
    id: workspaceId(),
    organizationId: "org",
    name: "Fixture",
    userId,
    tokenHash: workspaceTokenHash(await issueWorkspaceBootstrap(db, "org", now)),
    now,
  });
  const principal = {
    workspaceId: workspace.id,
    userId,
    role: "admin" as const,
    authenticatedAt: now,
    teamIds: [],
  };
  const host = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (from) =>
      Response.json(new URL(from.url).pathname, {
        headers: { "content-type": "application/x-git-upload-pack-advertisement" },
      }),
  });
  cleanups.push(() => host.stop(true));
  const coordinator = await openRunnerCoordinator({
    db,
    eventKey: Buffer.alloc(32, 7),
    root: join(root, "identity"),
    onError: (error) => logged.push(String(error)),
    enrollment: {
      url: "https://localhost",
      listener: { hostname: "127.0.0.1", port: 0, tls: SERVER_TLS },
    },
    repositoryAccess: {
      source: repositorySourceFor({
        gitAccess: async (name) => ({
          state: "ready",
          value: { url: `http://127.0.0.1:${host.port}/${name}.git`, signIn: null },
        }),
      }),
    },
  });
  cleanups.push(() => coordinator.stop());
  const access = Promise.withResolvers<WorkspaceAccess>();
  const dashboard = startServer({
    db,
    store: db,
    hostname: "127.0.0.1",
    port: 0,
    tls: SERVER_TLS,
    workspaceAccess: access.promise,
    runnerApi: coordinator.api,
    runnerHostEnrollment: coordinator.hostEnrollment,
    runnerControl: async (from, member, sessions) =>
      (await coordinator.browser(from, member, sessions)) ?? new Response(null, { status: 404 }),
  });
  cleanups.push(() => dashboard.stop(true));
  access.resolve(
    createWorkspaceAccess({
      store: db,
      publicUrl: `https://localhost:${dashboard.port}`,
      clientId: "",
      githubAttributionClient: { clientId: "client", clientSecret: "secret" },
      log() {},
    }),
  );
  const session = await issueWorkspaceSession(db, { userId, workspaceId: workspace.id, now });
  const ports = { runners: coordinator.enrollmentPort!, dashboard: dashboard.port! };
  async function joinPaws(name: string, code: string, port = ports.runners) {
    const answer = await send(port, "/api/runner-enrollments", { body: { token: code, name } });
    return { status: answer.status, body: JSON.parse(answer.body) };
  }
  return {
    db,
    root,
    logged,
    workspace,
    principal,
    coordinator,
    ports,
    cookie: `${WORKSPACE_COOKIE}=${session.token}`,
    join: joinPaws,
    async host(name: string) {
      const { token: code } = await coordinator.control.createEnrollment(principal, { name });
      const { status, body } = await joinPaws(name, code);
      expect(status).toBe(200);
      await coordinator.control.setStatus(principal, body.runnerId, "active");
      return { code, runnerId: body.runnerId as string, token: body.runnerToken as string };
    },
    async stored() {
      return JSON.stringify(
        await db.run(function* (q) {
          const rows: unknown[] = [];
          for (const table of Object.values(q.t))
            rows.push(yield* q.all(q.orm.select().from(table)));
          return rows;
        }),
      );
    },
  };
}

type Paws = Awaited<ReturnType<typeof paws>>;

async function assignRun({ db, workspace, coordinator, principal }: Paws, runnerId: string) {
  const now = Date.now();
  const item = await insertQueuedItem(db, { id: "item", now, sessionKey: "session" });
  const { run } = await beginImplementRun(db, item.id, now);
  await recordLinearInstallation(db, {
    organizationId: "org",
    oauthClientId: "client",
    appUserId: "app",
    sessionId: "session",
    teamId: "team",
    observedAtMs: now,
  });
  await bindLinearSessionTask(db, "session", item.delegationId, { actorId: principal.userId });
  const repository = { id: "fixture/repository", baseSha: "a".repeat(40) };
  await bindWorkItemRepository(db, item.id, repositoryBinding(repository));
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workspaceRepository)
      .values({ workspaceId: workspace.id, repository: repository.id, teamId: "team" }),
  );
  const id = workspaceId();
  await coordinator.work.assign({
    id,
    type: "run",
    runnerId,
    workspaceId: workspace.id,
    runId: run.id,
    itemId: item.id,
    generation: 1,
    issuedAt: now,
    expiresAt: now + 300_000,
    repository,
    profile: { agent: "codex", model: "scripted" },
    prompt: "Implement fixture.",
  });
  return { commandId: id, runId: run.id };
}

const commands = (answer: Answer) =>
  (JSON.parse(answer.body) as { commands: RunnerCommandEnvelope[] }).commands;

test("a runner joins once with its code and works with its token alone, on both addresses", async () => {
  const p = await paws();
  const { code, runnerId, token } = await p.host("Worker");
  expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect((await p.join("Worker", code)).status).toBe(401);
  expect((await p.join("Worker", code, p.ports.dashboard)).status).toBe(401);

  const { commandId, runId } = await assignRun(p, runnerId);
  for (const port of [p.ports.runners, p.ports.dashboard]) {
    const answer = await send(port, "/v1/commands", { token });
    expect(answer.status).toBe(200);
    expect(commands(answer).map(({ payload }) => payload.id)).toEqual([commandId]);
    expect((await send(port, "/v1/identity", { token })).body).toBe(JSON.stringify({ runnerId }));
  }
  const granted = await send(p.ports.dashboard, `/v1/runs/${runId}/grant`, {
    token,
    body: { commandId, generation: 1 },
  });
  expect(granted.status).toBe(200);
  const grant = JSON.parse(granted.body).token as string;
  const authorization = `Bearer ${grant}`;
  const git = (port: number, sent: Sent) =>
    send(
      port,
      `/v1/runs/${runId}/git/1/fixture%2Frepository/info/refs?service=git-upload-pack`,
      sent,
    );
  const refs = await git(p.ports.dashboard, { token, headers: { authorization } });
  expect(refs).toEqual({ status: 200, body: '"/fixture/repository.git/info/refs"' });
  const events = (sent: Sent) =>
    send(p.ports.dashboard, "/v1/events", {
      ...sent,
      body: { runId, generation: 1, sequence: 1, event: { type: "progress", text: "Working" } },
    });
  expect((await events({ token, headers: { authorization } })).status).toBe(200);

  const other = await p.host("Other");
  expect(commands(await send(p.ports.runners, "/v1/commands", { token: other.token }))).toEqual([]);
  const foreign = { token: other.token, headers: { authorization } };
  for (const [path, body] of [
    [`/v1/runs/${runId}/grant`, { commandId, generation: 1 }],
    [`/v1/runs/${runId}/artifacts`, {}],
    [`/v1/runs/${runId}/transcript/chunks`, {}],
    [`/v1/commands/${commandId}/ack`, {}],
  ] as const) {
    const refused = await send(p.ports.runners, path, { ...foreign, body });
    expect([path, refused.status >= 400]).toEqual([path, true]);
    expect(refused.body).not.toContain(grant);
  }
  expect([403, 409]).toContain((await git(p.ports.runners, foreign)).status);
  expect((await events(foreign)).status).toBeGreaterThanOrEqual(400);
  expect((await git(p.ports.runners, { headers: { authorization } })).status).toBe(403);

  const stored = await p.stored();
  expect(stored).toContain(workspaceTokenHash(token));
  for (const secret of [token, other.token, code]) {
    expect(stored).not.toContain(secret);
    expect(p.logged.join("\n")).not.toContain(secret);
  }
}, 30_000);

test("a command that was saved with a signature is still delivered", async () => {
  const p = await paws();
  const { runnerId, token } = await p.host("Worker");
  const { commandId } = await assignRun(p, runnerId);
  const [current] = commands(await send(p.ports.runners, "/v1/commands", { token }));
  const payload = Buffer.from(JSON.stringify(current!.payload)).toString("base64url");
  await seed(p.db, (q) =>
    q.orm
      .update(q.t.runnerCommand)
      .set({ envelope: { keyId: "old", payload, signature: "old" } })
      .where(eq(q.t.runnerCommand.id, commandId)),
  );
  expect(commands(await send(p.ports.runners, "/v1/commands", { token }))).toEqual([current!]);
}, 30_000);

test("revoking a runner ends its open request and refuses the next one", async () => {
  const p = await paws();
  const { runnerId, token } = await p.host("Worker");
  const other = await p.host("Other");
  const held = hold(p.ports.runners, token);
  await held.open;
  await send(p.ports.runners, "/v1/commands", { token });

  await p.coordinator.control.setStatus(p.principal, runnerId, "revoked");
  const ended = await held.answered;
  expect(ended.status).toBe(403);
  expect(JSON.parse(ended.body)).toEqual({ error: RUNNER_REVOKED_FENCED, code: "fenced" });
  for (const port of [p.ports.runners, p.ports.dashboard]) {
    const next = await send(port, "/v1/commands", { token });
    expect(next.status).toBe(403);
    expect(JSON.parse(next.body)).toEqual({ error: RUNNER_IDENTITY_REJECTED });
  }
  expect((await send(p.ports.runners, "/v1/commands", { token: other.token })).status).toBe(200);
  expect(await p.stored()).not.toContain(workspaceTokenHash(token));
}, 30_000);

test("deleting an issue VM ends its runner's open request and its token", async () => {
  const p = await paws();
  const now = Date.now();
  await insertQueuedItem(p.db, { id: "item", now, sessionKey: "session" });
  const vm = await p.db.transaction((q) =>
    recordIssueVmSteps(q, {
      workspaceId: p.workspace.id,
      itemId: "item",
      memberUserId: p.principal.userId,
      provider: "exe-dev",
      now,
    }),
  );
  const code = "issue-vm-code-for-one-use";
  const name = `paws-vm-${vm.toLowerCase()}`;
  await p.db.transaction((q) =>
    createRunnerEnrollmentSteps(q, {
      id: workspaceId(now),
      tokenHash: workspaceTokenHash(code),
      workspaceId: p.workspace.id,
      userId: p.principal.userId,
      name,
      expiresAt: now + 600_000,
      now,
      issueVmId: vm,
    }),
  );
  const { body } = await p.join(name, code);
  const token = body.runnerToken as string;
  const held = hold(p.ports.runners, token);
  await held.open;
  expect((await send(p.ports.runners, "/v1/commands", { token })).status).toBe(200);

  await seed(p.db, (q) =>
    q.orm.update(q.t.issueVm).set({ state: "deleting" }).where(eq(q.t.issueVm.id, vm)),
  );
  expect((await held.answered).status).toBe(403);
  expect((await send(p.ports.runners, "/v1/commands", { token })).status).toBe(403);
}, 30_000);

test("runners and people can't use each other's access, and the private address shows no dashboard", async () => {
  const p = await paws();
  const { token } = await p.host("Worker");
  const { runners, dashboard } = p.ports;
  const cookie = { cookie: p.cookie };
  expect((await send(dashboard, "/api/runners", { headers: cookie })).status).toBe(200);
  for (const port of [runners, dashboard]) {
    expect((await send(port, "/v1/commands", { headers: cookie })).status).toBe(403);
    expect(
      (await send(port, "/v1/commands", { headers: { authorization: `Bearer ${token}` } })).status,
    ).toBe(403);
  }
  const crossed: Record<string, string>[] = [
    { authorization: `Bearer ${token}` },
    { cookie: `${WORKSPACE_COOKIE}=${token}` },
    {},
  ];
  for (const headers of crossed)
    expect((await send(dashboard, "/api/runners", { token, headers })).status).toBe(401);
  for (const path of ["/", "/api/runners", "/dashboard", "/health", "/auth/github"]) {
    const answer = await send(runners, path, { token, headers: cookie });
    expect([path, answer.status, JSON.parse(answer.body)]).toEqual([
      path,
      404,
      { service: "paws", error: "Not found." },
    ]);
  }
}, 30_000);

test("a daemon's journal, status and errors never hold its token", async () => {
  const p = await paws();
  const { token: code } = await p.coordinator.control.createEnrollment(p.principal, {
    name: "Daemon",
  });
  const daemon = openRunnerDaemon({
    root: join(p.root, "daemon"),
    controlPlaneUrl: `https://localhost:${p.ports.runners}`,
    serverCa: SERVER_TLS.cert,
    allowedRepositories: [],
  });
  cleanups.push(() => daemon.close());
  const status = await daemon.enroll("Daemon", code);
  if (status.phase !== "paired") throw new Error("The daemon did not join");
  await daemon.heartbeat();
  const [{ hash }] = (await p.db.run((q) =>
    q.all(q.orm.select({ hash: q.t.runner.tokenHash }).from(q.t.runner)),
  )) as [{ hash: string }];
  await p.coordinator.control.setStatus(p.principal, status.runnerId, "revoked");
  const refused = await daemon.heartbeat().then(
    () => "",
    (error: Error) => `${error.message}\n${error.stack}`,
  );
  expect(refused).toContain("HTTP 403");
  const seen = [refused, JSON.stringify(daemon.status()), ...p.logged].join("\n");
  const tokens = seen.match(/[A-Za-z0-9_-]{43}/g) ?? [];
  expect(tokens.map(workspaceTokenHash)).not.toContain(hash);
}, 30_000);
