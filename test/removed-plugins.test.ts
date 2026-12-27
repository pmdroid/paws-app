import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  createAgentAccount,
  commitIssueProviderEventsSteps,
  issueProviderEventKey,
  issueProviderEventSteps,
  putHootStateSteps,
  readHootStateSteps,
  setIssueSourceValueSteps,
  updateSettingSteps,
} from "../src/db";
import { startPaws } from "../src/index";
import { itemAgentSteps, itemAgentWaitSteps } from "../src/loop/workspace-agent";
import { runPluginCli } from "../src/plugin-packages";
import { migratedHome, withHomeStore } from "./helpers";
import { localEnv, openLocalPaws } from "./local-paws";
import { installPackagedPlugin } from "./packaged-plugin";
import { seed, seedCredential } from "./pglite-fixtures";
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
    const open = async () => ({ store, close: async () => {} });
    expect(await runPluginCli(["install", ...folders], () => {}, console.error, open)).toBe(0);
  });
}

/* Why: The package calls the global fetch, so this answers for Jira and no test reaches the real one. */
function fakeJira() {
  const real = globalThis.fetch;
  const asked: string[] = [];
  const answer = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname !== JIRA) return real(input, init);
    asked.push(url.pathname);
    return new Response("{}", { status: 503 });
  };
  globalThis.fetch = Object.assign(answer, { preconnect: real.preconnect });
  closers.push(() => void (globalThis.fetch = real));
  return asked;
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
  const jiraCalls = fakeJira();
  const home = await migratedHome();
  closers.push(() => rmSync(home, { recursive: true, force: true }));
  const first = await running(localEnv(home));
  expect(await first.failing()).toEqual([]);
  expect(JSON.stringify(await first.read("/api/settings/issue-sources"))).not.toContain("Jira");
  expect((await first.hoot()).status).toBe(404);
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
      config: { site: "acme", email: "paws@example.test", apiToken: "token", startLabel: "paws" },
      createdAt: now,
      updatedAt: now,
    }),
  );
  const grant = {
    installation: digest,
    actor: { workspaceId, userId, linearUserId: null },
    expiresAt: now + 3_600_000,
    lineage: "lineage",
    secret: null,
  };
  await first.paws.store.transaction(function* (q) {
    yield* updateSettingSteps(q, `github-issues.v1:${workspaceId}`, () => '["acme/web"]', now);
    yield* putHootStateSteps(q, "grant", sha(GRANT), grant, now);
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
  // Why: This home has no GitHub sign-in, which GitHub Issues works through.
  expect(
    (await installed.failing())
      .filter(({ name }) => name.startsWith("Plugin "))
      .map(({ name, detail }) => `${name}: ${detail}`),
  ).toEqual([expect.stringMatching(/plugin-github-issues: .*needs GitHub/)]);
  expect((await installed.failing()).map(({ detail }) => detail).join("\n")).not.toContain(
    "no longer ships",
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

test("work and accounts of an agent without its package wait, and go on once it is installed", async () => {
  const home = await migratedHome();
  closers.push(() => rmSync(home, { recursive: true, force: true }));
  const env = localEnv(home);
  await withHomeStore(home, (db) => installPackagedPlugin(db, "codex"));
  const first = await running(env);
  const { workspaceId, userId } = first.session;
  const { id } = await createAgentAccount(first.paws.store, {
    workspaceId,
    ownerUserId: userId,
    agent: "codex",
    label: "Codex",
    now: 1,
  });
  await seedCredential(first.paws.store, id, "codex");
  const question = {
    clientToken: "question-1",
    title: "Which database should a small shop use?",
    brief: "Compare two options.",
    acceptanceCriteria: "",
    repository: null,
    mode: "answer",
  };
  const created = await first.request("/api/work", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(question),
  });
  expect(created.status).toBe(201);
  const { itemId } = (await created.json()) as { itemId: string };
  const choice = ({ paws }: typeof first) => paws.store.run((q) => itemAgentSteps(q, itemId));
  const wait = ({ paws }: typeof first) => paws.store.run((q) => itemAgentWaitSteps(q, itemId));
  const accounts = ({ paws }: typeof first) =>
    paws.store.run((q) =>
      q.all(
        q.orm
          .select({ id: q.t.agentAccount.id, agent: q.t.agentAccount.agent })
          .from(q.t.agentAccount),
      ),
    );
  expect(await first.paws.store.transaction((q) => itemAgentSteps(q, itemId))).toMatchObject({
    profile: { agent: "codex" },
  });
  expect(await accounts(first)).toEqual([{ id, agent: "codex" }]);
  await first.stop();

  await withHomeStore(home, (db) => seed(db, (q) => q.orm.delete(q.t.pluginPackage)));
  const without = await running(env);
  expect((await without.failing()).map(({ detail }) => detail).join("\n")).toContain(
    "install @pmdroid/paws-plugin-codex",
  );
  expect(await wait(without)).toBe("Agent not installed: codex");
  expect(await without.read("/api/agents")).toMatchObject({ agents: [] });
  expect(await accounts(without)).toEqual([{ id, agent: "codex" }]);
  await without.stop();

  await withHomeStore(home, (db) => installPackagedPlugin(db, "codex"));
  const installed = await running(env);
  expect(await wait(installed)).toBeNull();
  expect(await choice(installed)).toMatchObject({ profile: { agent: "codex" } });
  expect(await accounts(installed)).toEqual([{ id, agent: "codex" }]);
}, 90_000);
