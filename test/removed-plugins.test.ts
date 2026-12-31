import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  createAgentAccount,
  commitIssueProviderEventsSteps,
  changeWorkspaceWebhooksSteps,
  workspaceWebhooksSteps,
  issueProviderEventKey,
  issueProviderEventSteps,
  openVmAllocationsSteps,
  putHootStateSteps,
  readHootStateSteps,
  setIssueSourceValueSteps,
  updateSettingSteps,
  type Db,
} from "../src/db";
import { ISSUE_VM_SWEEP_JOB, issueVmName } from "../src/issue-vm";
import { setJournalSink } from "../src/journal";
import { vmProviderTokenPath } from "../src/config";
import { sealSecret } from "../src/credentials";
import { startPaws } from "../src/index";
import { itemProfilesSteps } from "../src/loop/workspace-agent";
import { runPluginCli } from "../src/plugin-packages";
import { parseRepositoryConfig } from "../src/repository-config";
import { BOAT_ENDPOINT } from "../packages/plugin-boat/src/plugin";
import { BOAT_SANDBOX, createFakeBoatApi } from "./fake-boat-api";
import { createFakeExeDevApi } from "./fake-exe-dev-api";
import { agentsYaml } from "./fixture-agents";
import { migratedHome, saveHomeSecret, withHomeStore } from "./helpers";
import { localEnv, openLocalPaws } from "./local-paws";
import { installPackagedPlugin } from "./packaged-plugin";
import { insertWorkItem, seed, seedCredential } from "./pglite-fixtures";
import { createJiraIssueSource } from "./plugin-sources";
import { saveTracker } from "./trackers";
import { waitFor } from "./wait-for";

const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

const CALLBACK = "https://hoot.example.test/auth/paws/callback";
const TOKEN = "a".repeat(64);
const GRANT = "g".repeat(43);
const JIRA = "acme.atlassian.net";
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

/* Why: The command that docs/plugins.md gives for an update. */
async function installFromSource(home: string, names: string[]) {
  const folders = names.map((name) => join(import.meta.dir, `../packages/plugin-${name}`));
  await withHomeStore(home, async (store) => {
    const open = async () => ({ store, close: async () => {}, secretsDir: join(home, "secrets") });
    expect(await runPluginCli(["install", ...folders], () => {}, console.error, open)).toBe(0);
  });
}

/* Why: The packages call the global fetch, so this answers for one service and no test reaches the real one. */
function fakeService(
  host: string,
  respond: (url: URL, init?: RequestInit) => Response | Promise<Response>,
) {
  const real = globalThis.fetch;
  const answer = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    return url.hostname === host ? respond(url, init) : real(input, init);
  };
  globalThis.fetch = Object.assign(answer, { preconnect: real.preconnect });
  closers.push(() => void (globalThis.fetch = real));
}

async function running(env: Record<string, string>) {
  const paws = await startPaws(env);
  let stopped = false;
  const stop = async () => {
    if (!stopped) await paws.stop();
    stopped = true;
  };
  closers.push(stop);
  const { request, session } = await openLocalPaws(paws.server);
  const read = async (path: string) => (await request(path)).json();
  const failing = async () =>
    (
      (await read("/api/settings/doctor")) as {
        checks: { name: string; ok: boolean; detail: string }[];
      }
    ).checks.filter(({ ok }) => !ok);
  // Why: A local Paws answers only its own page, so the call for Hoot comes from there.
  const hoot = () => request("/api/integrations/hoot/v1/connection");
  return { paws, session, request, read, failing, hoot, stop };
}

test("Paws starts without the packages of plugins in use, names each one, and goes on once they are installed", async () => {
  const jiraCalls: string[] = [];
  fakeService(JIRA, ({ pathname }) => {
    jiraCalls.push(pathname);
    return new Response("{}", { status: 503 });
  });
  const home = await migratedHome();
  closers.push(() => rmSync(home, { recursive: true, force: true }));
  const first = await running(localEnv(home));
  expect(await first.failing()).toEqual([]);
  expect(JSON.stringify(await first.read("/api/settings/issue-sources"))).not.toContain("Jira");
  expect((await first.hoot()).status).toBe(404);
  expect(await first.read("/api/settings/webhooks")).toMatchObject({ receiverHints: [] });
  const { workspaceId, userId } = first.session;
  const digest = sha(["paws-hoot-token-v3", workspaceId, CALLBACK, TOKEN].join("\0"));
  const now = Date.now();
  await seed(first.paws.store, (q) =>
    q.orm.insert(q.t.issueSourceInstall).values({
      id: "jira",
      workspaceId,
      source: "jira",
      instance: "jira",
      state: "connected",
      accountId: JIRA,
      createdAt: now,
      updatedAt: now,
    }),
  );
  await saveTracker(
    first.paws.store,
    { plugins: [createJiraIssueSource()], settingsChanged: async () => {} },
    (name, value) => sealSecret(join(home, "secrets"), name, value),
    workspaceId,
    "jira",
    { site: "acme", email: "paws@example.test", apiToken: "token", startLabel: "paws" },
  );
  const grant = {
    installation: digest,
    actor: { workspaceId, userId, linearUserId: null },
    expiresAt: now + 3_600_000,
    lineage: "lineage",
    secret: null,
  };
  await first.paws.store.transaction(function* (q) {
    const checked = JSON.stringify([{ repository: "acme/web" }]);
    yield* updateSettingSteps(q, `github-issues.v2:${workspaceId}`, () => checked, now);
    yield* q.exec(
      q.orm
        .insert(q.t.workspaceGithubConnection)
        .values({ workspaceId, repositories: '["acme/web"]' }),
    );
    yield* putHootStateSteps(q, "grant", sha(GRANT), grant, now);
    yield* changeWorkspaceWebhooksSteps(q, workspaceId, () => ({
      rows: [
        {
          id: "existing-subscription",
          url: "https://hoot.example.test/webhook",
          projectId: null,
          events: ["pull_request.merged"],
          revision: 2,
          enabled: true,
          verified: true,
          encryptedSecret: "sealed",
        },
      ],
      value: null,
    }));
    yield* setIssueSourceValueSteps(q, "jira", "value", "account", JIRA, now);
    const event = { instance: "jira", eventId: "label", externalId: "10001", key: "PAS-7" };
    yield* commitIssueProviderEventsSteps(
      q,
      [
        {
          ...{ ...event, event: "start_requested", actorId: "sam", closeOutcome: null },
          occurredAtMs: now,
        },
      ],
      { source: "webhook", deliveryId: null, now },
    );
  });
  await first.stop();

  const env = {
    ...localEnv(home),
    PAWS_PUBLIC_URL: "https://paws.example.test/",
    PAWS_HOOT_WORKSPACE_ID: workspaceId,
    PAWS_HOOT_CALLBACK_URL: CALLBACK,
    PAWS_HOOT_TOKEN_SHA256: digest,
  };
  const without = await running(env);
  expect(await without.read("/api/settings/webhooks")).toMatchObject({ receiverHints: [] });
  const named = (await without.failing()).map(({ detail }) => detail).join("\n");
  for (const name of ["jira", "github-issues", "hoot"])
    expect(named).toContain(`install @pmdroid/paws-plugin-${name}`);
  expect((await without.hoot()).status).toBe(404);
  await waitFor(async () => {
    const key = issueProviderEventKey("jira", "label");
    const event = await without.paws.store.run((q) => issueProviderEventSteps(q, key));
    expect(event?.outcome).toBeNull();
    return event?.lastError === "The source isn't running.";
  });
  expect(jiraCalls).toEqual([]);
  await seed(without.paws.store, (q) =>
    q.orm.update(q.t.issueProviderEvent).set({ nextAttemptAt: 0 }),
  );
  await without.stop();

  await installFromSource(home, ["jira", "github-issues", "hoot"]);
  const installed = await running(env);
  expect(await installed.read("/api/settings/webhooks")).toMatchObject({
    receiverHints: [{ invite: expect.stringContaining("Hoot") }],
  });
  expect(
    await installed.paws.store.run((q) => workspaceWebhooksSteps(q, workspaceId)),
  ).toMatchObject([
    {
      id: "existing-subscription",
      enabled: true,
      verified: true,
      revision: 2,
      encryptedSecret: "sealed",
    },
  ]);
  // Why: This home has no GitHub plugin, which GitHub Issues works through.
  expect(
    (await installed.failing())
      .filter(({ name }) => name.startsWith("plugin:"))
      .map(({ name, detail }) => `${name}: ${detail}`),
  ).toEqual([expect.stringMatching(/github-issues: .*needs the GitHub plugin/)]);
  expect((await installed.failing()).map(({ detail }) => detail).join("\n")).not.toContain(
    "isn't installed, but this Paws uses it",
  );
  // Why: Paws looks up the person who set the label before it starts work.
  await waitFor(() => jiraCalls.includes("/rest/api/3/user"));
  // Why: Hoot answers HTTPS alone; hoot-work.test.ts covers its links over HTTPS.
  expect(await (await installed.hoot()).json()).toEqual({
    error: "This integration requires HTTPS.",
  });
  expect(
    await installed.paws.store.run((q) => readHootStateSteps<typeof grant>(q, "grant", sha(GRANT))),
  ).toEqual(grant);
}, 60_000);

const installCodex = async (db: Db) => {
  for (const name of ["codex", "openai"]) await installPackagedPlugin(db, name);
};

test("work and accounts of an agent without its package wait, and go on once it is installed", async () => {
  const home = await migratedHome();
  closers.push(() => rmSync(home, { recursive: true, force: true }));
  const env = localEnv(home);
  fakeService("models.dev", () =>
    Response.json({ openai: { models: { example: { id: "example" } } } }),
  );
  await withHomeStore(home, installCodex);
  const first = await running(env);
  const { workspaceId, userId } = first.session;
  const { id } = await createAgentAccount(first.paws.store, {
    workspaceId,
    ownerUserId: userId,
    agent: "codex",
    now: 1,
  });
  await seedCredential(first.paws.store, id, "codex");
  await seed(
    first.paws.store,
    (q) =>
      q.orm.insert(q.t.repositoryCatalog).values({
        ...{ repository: "acme/widgets", owner: "acme", repo: "widgets", refreshedAt: 1 },
        ...{ remoteUrl: "https://git.example.invalid/acme/widgets.git", defaultBranch: "main" },
      }),
    (q) =>
      q.orm
        .insert(q.t.workspaceRepository)
        .values({ workspaceId, repository: "acme/widgets", teamId: "" }),
  );
  const work = {
    clientToken: "work-1",
    title: "Sort widgets by colour",
    brief: "Add a colour sort.",
    acceptanceCriteria: "",
    repository: "acme/widgets",
  };
  const created = await first.request("/api/work", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(work),
  });
  expect(created.status).toBe(201);
  const { itemId } = (await created.json()) as { itemId: string };
  const codex = { agent: "codex", model: "implement-model" };
  const review = { ...codex, model: "review-model" };
  const file = parseRepositoryConfig(agentsYaml({ implementer: codex, reviewer: review }));
  const agents = ({ paws }: typeof first) =>
    paws.store.run((q) => itemProfilesSteps(q, itemId, file));
  const accounts = ({ paws }: typeof first) =>
    paws.store.run((q) =>
      q.all(
        q.orm
          .select({ id: q.t.agentAccount.id, agent: q.t.agentAccount.agent })
          .from(q.t.agentAccount),
      ),
    );
  const chosen = { profiles: { implementer: { agent: "codex" } } };
  expect(await agents(first)).toMatchObject(chosen);
  expect(await accounts(first)).toEqual([{ id, agent: "codex" }]);
  await first.stop();

  await withHomeStore(home, (db) => seed(db, (q) => q.orm.delete(q.t.pluginPackage)));
  const without = await running(env);
  expect((await without.failing()).map(({ detail }) => detail).join("\n")).toContain(
    "install @pmdroid/paws-plugin-codex",
  );
  expect(await agents(without)).toContain(
    "names Codex as the implementer, and that agent isn't installed",
  );
  expect(await without.read("/api/agents")).toMatchObject({ agents: [] });
  expect(await accounts(without)).toEqual([{ id, agent: "codex" }]);
  await without.stop();

  await withHomeStore(home, installCodex);
  const installed = await running(env);
  expect(await agents(installed)).toMatchObject(chosen);
  expect(await accounts(installed)).toEqual([{ id, agent: "codex" }]);
}, 90_000);

const sleepingVms = {
  "exe-dev": (name: string) => {
    const api = createFakeExeDevApi();
    api.vms.set(name, "paused");
    fakeService("exe.dev", (url, init) => api.fetch(url, init));
    return { calls: api.commands, awake: () => api.vms.get(name) === "running" };
  },
  boat: () => {
    const api = createFakeBoatApi("archived");
    fakeService(new URL(BOAT_ENDPOINT).host, (url, init) => api.fetch(url, init));
    return { calls: api.calls, awake: () => api.state === "ready" && !api.deleted };
  },
};

test.each<keyof typeof sleepingVms>(["exe-dev", "boat"])(
  "a sleeping %s VM is kept without its package, and wakes once it is installed",
  async (provider) => {
    const id = "01SLEEPINGVM00000000000000";
    const name = issueVmName(id, provider);
    const vm = sleepingVms[provider](name);
    const home = await migratedHome();
    closers.push(() => rmSync(home, { recursive: true, force: true }));
    await saveHomeSecret(vmProviderTokenPath(home, provider), "saved-key", home);
    const first = await running(localEnv(home));
    const { workspaceId, userId } = first.session;
    await insertWorkItem(first.paws.store, "PAS-7");
    await seed(first.paws.store, (q) =>
      q.orm.insert(q.t.issueVm).values({
        ...{ id, workspaceId, itemId: "PAS-7", memberUserId: userId, provider },
        providerVmId: provider === "boat" ? BOAT_SANDBOX : null,
        ...{ state: "asleep", want: "awake", createdAt: Date.now(), stateAt: Date.now() },
      }),
    );
    await first.stop();

    const lines: string[] = [];
    const restore = setJournalSink((line) => lines.push(line));
    closers.push(() => restore());
    const without = await running(localEnv(home));
    const named = (await without.failing()).map(({ detail }) => detail);
    const expected = expect.stringMatching(
      new RegExp(`install @pmdroid/paws-plugin-${provider} .*These VMs still exist: ${name}\\.`),
    );
    expect(named).toContainEqual(expected);
    expect(lines).toContainEqual(expected);
    // Why: Paws looks at its VMs every few seconds. The next look is made due, so the test doesn't wait for it.
    const look = (db: Db) =>
      seed(db, (q) =>
        q.orm.update(q.t.job).set({ runAt: 0 }).where(eq(q.t.job.queue, ISSUE_VM_SWEEP_JOB)),
      );
    await look(without.paws.store);
    await waitFor(() => lines.some((line) => line.includes(`No issue VM driver for ${provider}`)), {
      timeoutMs: 20_000,
    });
    const stored = (db: Db) => db.run((q) => q.one(q.orm.select().from(q.t.issueVm)));
    expect(await stored(without.paws.store)).toMatchObject({
      ...{ state: "asleep", want: "awake", deletedAt: null, failure: null },
    });
    expect(vm.calls).toEqual([]);
    await without.stop();

    await installFromSource(home, [provider]);
    const off = await running({ ...localEnv(home), PAWS_PLUGINS: "off" });
    expect((await off.failing()).map(({ detail }) => detail)).toContainEqual(
      expect.stringContaining(`These still exist: ${name}.`),
    );
    await off.stop();

    const installed = await running(localEnv(home));
    await look(installed.paws.store);
    await waitFor(async () => (await stored(installed.paws.store))?.state === "awake", {
      timeoutMs: 20_000,
    });
    expect(vm.awake()).toBe(true);
    expect((await installed.failing()).map(({ detail }) => detail).join("\n")).not.toContain(name);
  },
  60_000,
);

test("an open Hetzner server is named and stays booked without its package", async () => {
  const id = "01SLEEPINGVM00000000000000";
  const name = issueVmName(id, "hetzner");
  const calls: string[] = [];
  fakeService("api.hetzner.cloud", ({ pathname }) => {
    calls.push(pathname);
    return new Response("{}", { status: 503 });
  });
  const home = await migratedHome();
  closers.push(() => rmSync(home, { recursive: true, force: true }));
  const first = await running(localEnv(home));
  const { workspaceId, userId } = first.session;
  const now = Date.now();
  await insertWorkItem(first.paws.store, "PAS-7");
  await seed(first.paws.store, (q) =>
    q.orm.insert(q.t.issueVm).values({
      ...{ id, workspaceId, itemId: "PAS-7", memberUserId: userId, provider: "hetzner" },
      ...{ state: "awake", want: "asleep", createdAt: now, stateAt: now },
    }),
  );
  await seed(first.paws.store, (q) =>
    q.orm.insert(q.t.hetznerAllocation).values({
      ...{ vmId: id, generation: 1, installationId: "paws-1", serverType: "cpx22" },
      ...{ location: "hel1", hourlyUsdMicros: 42_000, startedAt: now },
    }),
  );
  await first.stop();

  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  closers.push(() => restore());
  const without = await running(localEnv(home));
  const { store } = without.paws;
  const named = (await without.failing()).map(({ detail }) => detail);
  const expected = expect.stringMatching(
    new RegExp(`install @pmdroid/paws-plugin-hetzner .*These VMs still exist: ${name}\\.`),
  );
  expect(named).toContainEqual(expected);
  expect(lines).toContainEqual(expected);
  await seed(store, (q) =>
    q.orm.update(q.t.job).set({ runAt: 0 }).where(eq(q.t.job.queue, ISSUE_VM_SWEEP_JOB)),
  );
  await waitFor(() => lines.some((line) => line.includes("No issue VM driver for hetzner")), {
    timeoutMs: 20_000,
  });
  expect(await store.run((q) => q.one(q.orm.select().from(q.t.issueVm)))).toMatchObject({
    ...{ state: "awake", want: "asleep", deletedAt: null },
  });
  expect(await store.run((q) => openVmAllocationsSteps(q, "hetzner"))).toHaveLength(1);
  expect(calls).toEqual([]);
}, 60_000);
