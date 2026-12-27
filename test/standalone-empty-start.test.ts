import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CODE_NEEDS_REPOSITORY } from "../src/core";
import { createHash } from "node:crypto";
import {
  chooseWorkspaceAgentSteps,
  createAgentAccount,
  insertPluginPackageSteps,
  workspaceAgentChoiceSteps,
  type Db,
} from "../src/db";
import { startPaws } from "../src/index";
import { itemAgentSteps, itemAgentWaitSteps } from "../src/loop/workspace-agent";
import { openRunnerDaemon } from "../src/runner-daemon";
import { migratedHome, withHomeStore } from "./helpers";
import { installPackagedPlugin } from "./packaged-plugin";
import { createRunnerCaFixture } from "./local/runner-ca";
import { localEnv, openLocalPaws } from "./local-paws";
import { seed, seedCredential } from "./pglite-fixtures";

const root = mkdtempSync(join(tmpdir(), "paws-empty-start-"));
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function started(env: Record<string, string>, options?: Parameters<typeof startPaws>[1]) {
  const paws = await startPaws(env, options);
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await paws.stop();
  };
  closers.push(stop);
  const opened = await openLocalPaws(paws.server);
  const read = async (path: string) => {
    const answer = await opened.request(path);
    return { status: answer.status, body: (await answer.json()) as Record<string, unknown> };
  };
  const send = async (path: string, body: unknown) => {
    const answer = await opened.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: answer.status, body: (await answer.json()) as Record<string, unknown> };
  };
  return { store: paws.store, session: opened.session, read, send, stop };
}

const question = {
  clientToken: "question-1",
  title: "Which database should a small shop use?",
  brief: "Compare two options.",
  acceptanceCriteria: "",
  repository: null,
  mode: "answer",
};

test("an empty local Paws offers New work without code, and says what is missing to run it", async () => {
  const { read } = await started(localEnv(await migratedHome()));
  expect(await read("/api/work")).toEqual({
    status: 200,
    body: {
      canStart: true,
      reason: null,
      repositories: [],
      modes: ["answer", "artifact", "plan"],
      local: {
        codeRefusal: CODE_NEEDS_REPOSITORY,
        missing: ["agent", "machine"],
        empty: true,
        folders: [],
      },
    },
  });
  expect((await read("/api/setup")).body).toMatchObject({
    local: true,
    linear: false,
    github: false,
  });
}, 60_000);

test("a draft saved with nothing connected survives a restart and starts once an agent is signed in", async () => {
  const env = localEnv(await migratedHome());
  const first = await started(env);
  const saved = await first.send("/api/work/proposals", question);
  expect(saved.status).toBe(201);
  const itemId = saved.body.itemId as string;
  await first.stop();

  const again = await started(env);
  const { proposals } = (await again.read("/api/work/proposals")).body as {
    proposals: { itemId: string; title: string; version: number }[];
  };
  expect(proposals).toMatchObject([{ itemId, title: question.title }]);
  const { workspaceId, userId } = again.session;
  const account = await createAgentAccount(again.store, {
    workspaceId,
    ownerUserId: userId,
    agent: "codex",
    label: "Codex",
    now: 1,
  });
  await seedCredential(again.store, account.id, "codex");
  expect((await again.read("/api/work")).body.local).toMatchObject({
    missing: ["machine"],
    empty: false,
  });
  const { version } = proposals[0]!;
  const start = await again.send("/api/work/proposals", { itemId, version, action: "start" });
  expect(start.status).toBe(201);
  expect((await again.read("/api/work/proposals")).body).toEqual({ proposals: [] });
  expect((await again.read("/api/work")).body.local).toMatchObject({ empty: false });
}, 90_000);

const connectRepository = (store: Db, workspaceId: string) =>
  seed(
    store,
    (q) =>
      q.orm.insert(q.t.repositoryCatalog).values({
        repository: "acme/widgets",
        owner: "acme",
        repo: "widgets",
        remoteUrl: "https://git.example.invalid/acme/widgets.git",
        defaultBranch: "main",
        refreshedAt: 1,
      }),
    (q) =>
      q.orm
        .insert(q.t.workspaceRepository)
        .values({ workspaceId, repository: "acme/widgets", teamId: "" }),
  );

const SAMPLE_AGENT = `
  import { createFakeAgentProvider } from "${import.meta.resolve("../src/plugins")}";
  const agent = createFakeAgentProvider();
  export default () => ({
    ...agent,
    definition: { ...agent.definition, settings: { schemaVersion: 1, scope: "workspace", schema: { type: "object", properties: {} } } },
  });`;

async function installSampleAgent(store: Db, change: object = {}, code = SAMPLE_AGENT) {
  const manifest = {
    format: 1,
    package: "@acme/paws-sample-agent",
    version: "0.2.0",
    id: "sample-agent",
    kind: "agent-provider",
    label: "Sample agent",
    apiVersion: 1,
    needs: [],
    entry: "plugin.js",
    sha256: createHash("sha256").update(code).digest("hex"),
    ...change,
  };
  await store.run((q) =>
    insertPluginPackageSteps(q, {
      package: manifest.package,
      version: manifest.version,
      kind: manifest.kind,
      pluginId: manifest.id,
      manifest,
      integrity: "sha512-test",
      sha256: manifest.sha256,
      code: new TextEncoder().encode(code),
      installedBy: "owner",
      installedAt: 1,
    }),
  );
}

test("work saved in a Paws without a coding agent waits, and the first installed agent takes it", async () => {
  const home = await migratedHome();
  const env = localEnv(home);
  const first = await started(env);
  const setup = async ({ read }: typeof first) =>
    ((await read("/api/setup")).body.plugins as { agent: string }).agent;
  expect(await setup(first)).toBe("missing");
  expect(await first.read("/api/agents")).toEqual({
    status: 200,
    body: { admin: true, agents: [] },
  });
  await connectRepository(first.store, first.session.workspaceId);
  const work = await first.send("/api/work", {
    ...question,
    mode: "code",
    repository: "acme/widgets",
  });
  expect(work.status).toBe(201);
  const itemId = work.body.itemId as string;
  expect(await first.store.run((q) => itemAgentWaitSteps(q, itemId))).toBe("Add a coding agent");

  await installSampleAgent(first.store);
  expect(await setup(first)).toBe("restart");
  await first.stop();

  const again = await started(env);
  expect(await setup(again)).toBe("ready");
  expect((await again.read("/api/agents")).body.agents).toMatchObject([
    { id: "sample-agent", supports: { presets: false, sharedKeys: false } },
  ]);
  expect(await again.store.run((q) => itemAgentWaitSteps(q, itemId))).toBeNull();
  expect(await again.store.run((q) => itemAgentSteps(q, itemId))).toMatchObject({
    profile: { agent: "sample-agent" },
  });
  await seed(again.store, (q) =>
    q.orm.insert(q.t.run).values({
      id: "run",
      itemId,
      agent: "sample-agent",
      kind: "implement",
      status: "active",
      createdAt: 1,
      updatedAt: 1,
    }),
  );
  expect((await again.read("/api/setup")).body.plugins).toBeUndefined();
}, 90_000);

test("a workspace on Claude keeps it next to an installed agent until an admin chooses the other", async () => {
  const home = await migratedHome();
  await withHomeStore(home, (db) => installPackagedPlugin(db, "claude"));
  const env = localEnv(home);
  const first = await started(env);
  const { workspaceId, userId } = first.session;
  const selected = async ({ store }: typeof first) =>
    (await store.run((q) => workspaceAgentChoiceSteps(q, workspaceId))).selected?.agent;
  const choose = ({ store }: typeof first, agent: string) =>
    store.transaction(function* (q) {
      const { revision } = yield* workspaceAgentChoiceSteps(q, workspaceId);
      return yield* chooseWorkspaceAgentSteps(q, { workspaceId, userId }, { agent, revision }, 1);
    });
  expect(await choose(first, "claude")).toBe(200);
  await installSampleAgent(first.store);
  await first.stop();

  const again = await started(env);
  expect(await selected(again)).toBe("claude");
  expect(await choose(again, "sample-agent")).toBe(200);
  expect(await selected(again)).toBe("sample-agent");
  await again.stop();

  const off = await started({ ...env, PAWS_PLUGINS: "off" });
  const choice = await off.store.run((q) => workspaceAgentChoiceSteps(q, workspaceId));
  expect(choice.agents).toEqual([]);
  expect(choice.reason).toBeString();
}, 90_000);

test("our package for Claude or Codex leaves one agent per ID, the admin's choice and no agent that was gone", async () => {
  const home = await migratedHome();
  await withHomeStore(home, (db) => installPackagedPlugin(db, "opencode"));
  const env = localEnv(home);
  const first = await started(env);
  const { workspaceId, userId } = first.session;
  await first.store.transaction(function* (q) {
    const { revision } = yield* workspaceAgentChoiceSteps(q, workspaceId);
    const chosen = { agent: "opencode", revision };
    return yield* chooseWorkspaceAgentSteps(q, { workspaceId, userId }, chosen, 1);
  });
  const claude = SAMPLE_AGENT.replace("Provider()", 'Provider("claude")');
  for (const [id, code] of [
    ["claude", claude],
    ["codex", 'throw new Error("no");'],
  ] as const)
    await installSampleAgent(first.store, { package: `@pmdroid/paws-plugin-${id}`, id }, code);
  await first.stop();

  const again = await started(env);
  const choice = await again.store.run((q) => workspaceAgentChoiceSteps(q, workspaceId));
  expect(choice.agents.map(({ id }) => id)).toEqual(["claude", "opencode"]);
  expect(choice.selected?.agent).toBe("opencode");
  const { plugins, bundled } = (await again.read("/api/settings/plugin-packages")).body as {
    plugins: { id: string }[];
    bundled: { id: string }[];
  };
  expect(plugins.toSorted((a, b) => a.id.localeCompare(b.id))).toMatchObject([
    { id: "claude", state: "running", runnerCopy: true },
    { id: "codex", state: "failed", runnerCopy: false },
    { id: "opencode", state: "running", runnerCopy: true },
  ]);
  expect(bundled.map(({ id }) => id)).not.toContainAnyValues(["claude", "codex", "opencode"]);
  await again.stop();

  const without = await started({ ...env, PAWS_PLUGINS: "off" });
  expect((await without.read("/api/agents")).body.agents).toEqual([]);
}, 90_000);

test("code work without a repository is refused with the sentence New work shows", async () => {
  const { read, send, store, session } = await started(localEnv(await migratedHome()));
  const refusal = { status: 400, body: { error: CODE_NEEDS_REPOSITORY } };
  const code = { ...question, clientToken: "code-1", mode: "code" };
  expect(await send("/api/work", code)).toEqual(refusal);
  expect(await send("/api/work/proposals", code)).toEqual(refusal);
  const { body } = await send("/api/work/proposals", question);
  const revise = (fields: Record<string, unknown>) =>
    send("/api/work/proposals", { itemId: body.itemId, version: 0, action: "revise", fields });
  expect(await revise({ mode: "code" })).toEqual(refusal);

  await connectRepository(store, session.workspaceId);
  expect((await read("/api/work")).body).toMatchObject({
    modes: ["code", "answer", "artifact", "plan"],
    local: { codeRefusal: null },
  });
  expect((await revise({ mode: "code" })).status).toBe(200);
}, 60_000);

test("Doctor passes on an empty local Paws and names Linear and GitHub as not connected", async () => {
  const { read } = await started(localEnv(await migratedHome()));
  const { checks } = (await read("/api/settings/doctor")).body as {
    checks: { name: string; ok: boolean; note?: true; detail: string }[];
  };
  // Why: Whether the agent programs are installed depends on the computer that runs this test.
  const failing = checks.filter((check) => !check.ok && !check.name.endsWith("-acp"));
  expect(failing).toEqual([]);
  for (const name of ["linear", "github"])
    expect(checks.find((check) => check.name === name)).toEqual({
      name,
      ok: true,
      note: true,
      detail: "not connected; a local Paws can't connect it yet",
    });
}, 60_000);

test("a runner joins a local Paws that has no GitHub App and no public address", async () => {
  // Why: The enrollment address may not be loopback. This one reaches the same computer without needing its network name.
  const host = "0.0.0.0";
  const fixture = createRunnerCaFixture(join(root, "tls"), `DNS:localhost,IP:${host}`);
  const { keyPath, certPath } = fixture.issue("server");
  const [runnerPort, enrollmentPort] = freePorts(2);
  const { send, read } = await started({
    ...localEnv(await migratedHome()),
    PAWS_EXECUTION: "remote",
    PAWS_RUNNER_HOST: "127.0.0.1",
    PAWS_RUNNER_PORT: String(runnerPort),
    PAWS_RUNNER_URL: `https://localhost:${runnerPort}`,
    PAWS_RUNNER_TLS_KEY_PATH: keyPath,
    PAWS_RUNNER_TLS_CERT_PATH: certPath,
    PAWS_RUNNER_CA_PATH: fixture.caPath,
    PAWS_RUNNER_ENROLLMENT_HOST: host,
    PAWS_RUNNER_ENROLLMENT_PORT: String(enrollmentPort),
    PAWS_RUNNER_ENROLLMENT_URL: `https://${host}:${enrollmentPort}`,
  });
  const offered = await send("/api/runners/enrollments", { name: "Home server", kind: "vm_host" });
  expect(offered.status).toBe(200);
  const { token, config } = offered.body as {
    token: string;
    config: { controlPlaneUrl: string; runnerApiUrl: string; serverCa?: string };
  };
  const runner = openRunnerDaemon({
    root: join(root, "runner"),
    ...config,
    allowedRepositories: [],
  });
  try {
    expect((await runner.enroll("Home server", token)).phase).toBe("paired");
    await runner.heartbeat();
    expect(JSON.stringify((await read("/api/runners")).body)).toContain("Home server");
  } finally {
    runner.close();
  }
}, 90_000);

function freePorts(count: number): number[] {
  const servers = Array.from({ length: count }, () =>
    Bun.serve({ hostname: "0.0.0.0", port: 0, fetch: () => new Response() }),
  );
  const ports = servers.map((server) => server.port!);
  for (const server of servers) server.stop(true);
  return ports;
}
