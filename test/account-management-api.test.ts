import { ownAgent, ownAgents } from "./plugin-sources";
import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { createFakeAgentProvider } from "../src/plugins";
import { createAccountManagement, shareProviderKeys } from "../src/account-management";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAccountUsage } from "../src/agent-auth";
import { readAgentCredentialSteps, writeAgentCredentialSteps } from "../src/credentials";
import {
  agentCredentialCiphertextSteps,
  agentAccountSignInMethodSteps,
  bindAgentAccountSteps,
  centralAgentAccountsSteps,
  createAgentAccountSteps,
  duplicateAgentAccountsSteps,
  listAgentBindingsSteps,
  recordAccountObservationSteps,
  oldKeyAccountsSteps,
  ownerHasSignedInAgentAccountSteps,
  providerKeyAccountsSteps,
  providerUsageSteps,
  saveProviderUsageSteps,
  setAgentAccountEnabled,
  setAgentAccountSignInMethodSteps,
  readAgentAuthSteps,
  updateRunnerStatusSteps,
  writeAgentCredentialCiphertextSteps,
  postgresDb,
  type Db,
} from "../src/db";
import { setJournalSink } from "../src/journal";
import type { WorkspacePrincipal } from "../src/workspace";
import {
  describePglite,
  sealedCredentialSecret,
  seed,
  withoutForeignKeys,
} from "./pglite-fixtures";
import { OWN_KEY_INFERENCE, testInferenceProviders } from "./inference-catalogue";
import { seedRunner } from "./runner-rows";

const RUNNER = "01JRUNNER0000000000000000A";
const accountAuth = (db: Db, id: string) =>
  db.run(function* (q) {
    const a = q.t.agentAccount;
    return (yield* q.one(q.orm.select({ auth: a.auth }).from(a).where(eq(a.id, id))))?.auth;
  });

const principal: WorkspacePrincipal = {
  workspaceId: "acme",
  userId: "ada",
  role: "admin",
  authenticatedAt: 1_800_000_000_000,
  teamIds: [],
};

const call = (method: string, path: string) =>
  createAccountManagement()(
    new Request(`http://127.0.0.1:8787${path}`, {
      method,
      ...(method === "GET" ? {} : { headers: { "content-type": "application/json" }, body: "{}" }),
    }),
    principal,
  );

test("the Runners page's health routes pass through to runner control", async () => {
  for (const [method, path] of [
    ["GET", `/api/runners/${RUNNER}/health`],
    ["GET", "/api/runners"],
  ])
    expect(await call(method!, path!)).toBeNull();
});

const NOW = 1_800_000_000_000;
type Answer = {
  id: string;
  canManage: boolean;
  accounts: Record<string, unknown>[];
};

describePglite((connect) => {
  test("a plugin agent's own reader fills its account while the plugin is on", async () => {
    const { db, close } = await connect();
    const secretsDir = mkdtempSync(join(tmpdir(), "plugin-usage-"));
    try {
      await withoutForeignKeys(db);
      await seed(db, (q) =>
        q.orm.insert(q.t.workspace).values({ id: "acme", name: "acme", createdAt: NOW }),
      );
      const id = "sample-agent";
      let enabled = true;
      let time = NOW;
      let usedPercent = 100;
      const seen: unknown[] = [];
      const store = postgresDb(db.orm, () =>
        enabled ? new Map([[id, "Sample agent"]]) : undefined,
      );
      const account = await store.run((q) =>
        createAgentAccountSteps(q, {
          workspaceId: "acme",
          ownerUserId: "ada",
          agent: id,
          label: "Personal",
          now: NOW,
        }),
      );
      const files = [{ path: ".sample/token.json", data: "e30=" }];
      await store.transaction((q) =>
        writeAgentCredentialSteps(q, secretsDir, {
          accountId: account.id,
          runnerId: null,
          version: 1,
          now: NOW,
          blob: JSON.stringify(files),
        }),
      );
      const usage = createAccountUsage({
        store,
        secretsDir,
        now: () => time,
        provider: (agent) =>
          enabled && agent === id
            ? {
                ...createFakeAgentProvider(),
                usage: async (credential) => {
                  seen.push(credential.files);
                  return {
                    state: "ok",
                    limits: [{ window: "Weekly", usedPercent, resetsAt: NOW + 60_000 }],
                  };
                },
              }
            : undefined,
      });
      const stored = () => store.run((q) => providerUsageSteps(q, account.id));
      await usage.tick();
      expect(seen).toEqual([files]);
      expect(await stored()).toMatchObject({ state: "exhausted", resetsAt: NOW + 60_000 });
      time += 120_000;
      usedPercent = 5;
      await usage.tick();
      expect(await stored()).toMatchObject({ state: "ok" });
      enabled = false;
      await usage.tick();
      expect(seen).toHaveLength(2);

      for (const disable of ["plugin", "account"]) {
        seen.length = 0;
        const entered = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        const queued = Promise.withResolvers<void>();
        const provider = createFakeAgentProvider();
        const method = provider.signIns[0];
        if (method?.kind !== "token") throw new Error("Expected a token method");
        let checks = 0;
        method.tokenHealth = () => {
          checks++;
          return null;
        };
        provider.usage = async (credential) => {
          seen.push(credential.files);
          entered.resolve();
          await resume.promise;
          return { state: "sign-in-refused", retryAfterMs: null };
        };
        enabled = true;
        let waiting = false;
        const reader = () => {
          if (waiting) queued.resolve();
          return enabled ? provider : undefined;
        };
        const poll = createAccountUsage({ store, secretsDir, provider: reader });
        const first = poll.tick();
        await entered.promise;
        waiting = true;
        const next = poll.tick(account.id);
        await queued.promise;
        const target = { workspaceId: "acme", accountId: account.id, now: time };
        if (disable === "plugin") enabled = false;
        else await setAgentAccountEnabled(store, { ...target, enabled: false });
        resume.resolve();
        await Promise.all([first, next]);
        expect(checks).toBe(1);
        expect(seen).toHaveLength(1);
        expect(await stored()).toMatchObject({ state: "ok" });

        expect(await store.run((q) => readAgentAuthSteps(q, account.id))).toBeNull();
        if (disable === "account") continue;
        enabled = true;
        await createAccountUsage({
          secretsDir,
          provider: reader,
          store: {
            ...store,
            async transaction(body) {
              const result = await store.transaction(body);
              enabled = false;
              return result;
            },
          },
        }).tick();
        expect(enabled).toBe(false);
        expect(checks).toBe(1);
        expect(seen).toHaveLength(1);
      }
    } finally {
      rmSync(secretsDir, { recursive: true, force: true });
      await close();
    }
  });

  test("installed plugin accounts display a trusted label without exposing member sign-in", async () => {
    const { db, close } = await connect();
    try {
      await withoutForeignKeys(db);
      await seed(db, (q) =>
        q.orm.insert(q.t.workspace).values({ id: "acme", name: "acme", createdAt: NOW }),
      );
      const id = "sample-agent";
      let enabled = true;
      const store = postgresDb(db.orm, () =>
        enabled ? new Map([[id, "Sample agent"]]) : undefined,
      );
      const account = await store.run((q) =>
        createAgentAccountSteps(q, {
          workspaceId: "acme",
          ownerUserId: "ada",
          agent: id,
          label: "Personal",
          now: NOW,
        }),
      );
      const api = createAccountManagement({ store });
      const path = "http://localhost/api/runners/agent-accounts";
      const list = async () => (await api(new Request(path), principal))?.json();
      expect(await list()).toMatchObject({
        plugins: [{ id, label: "Sample agent", installed: true }],
      });
      for (const action of ["browser-sign-in", "sign-in", "extra-usage"])
        expect(
          (
            await api(
              new Request(path + "/" + account.id + "/" + action, { method: "POST" }),
              principal,
            )
          )?.status,
        ).toBe(404);
      enabled = false;
      expect(await list()).toMatchObject({
        plugins: [{ id, label: id, installed: false }],
        accounts: [{ id: account.id, agent: id }],
      });
    } finally {
      await close();
    }
  });

  test("a member runs a plugin agent on their own checked key, and nobody else can change it", async () => {
    const { db, close } = await connect();
    const secretsDir = mkdtempSync(join(tmpdir(), "plugin-key-"));
    const logged: string[] = [];
    const restore = setJournalSink((line) => logged.push(line));
    try {
      await withoutForeignKeys(db);
      await seed(db, (q) =>
        q.orm.insert(q.t.workspace).values({ id: "acme", name: "acme", createdAt: NOW }),
      );
      const id = "sample-agent";
      let enabled = true;
      const store = postgresDb(db.orm, () =>
        enabled ? new Map([[id, "Sample agent"]]) : undefined,
      );
      const provider = { ...createFakeAgentProvider(), inference: OWN_KEY_INFERENCE.agent(id)! };
      const checked = testInferenceProviders(["sample"], OWN_KEY_INFERENCE);
      const api = createAccountManagement({
        store,
        secretsDir,
        now: () => NOW,
        plugins: () => provider,
        agents: () => (enabled ? [provider] : []),
        inferenceProviders: checked.providers,
      });
      const send = async (method: string, path = "", body?: unknown, as = principal) => {
        const response = (await api(
          new Request("http://localhost/api/runners/agent-accounts" + path, {
            method,
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }),
          as,
        ))!;
        return { status: response.status, text: await response.text() };
      };
      expect((await send("POST", "", { agent: "unknown-agent", label: "X" })).status).toBe(404);
      const created = await send("POST", "", { agent: id, label: "Mine" });
      expect(created.status).toBe(201);
      expect((await send("POST", "", { agent: id, label: "Second" })).text).toContain(
        "already has a Sample agent account",
      );
      const holder = { workspaceId: "acme", ownerUserId: "ada" };
      const saved = () => store.run((q) => providerKeyAccountsSteps(q, holder));
      const usable = () =>
        store.run((q) =>
          ownerHasSignedInAgentAccountSteps(
            q,
            { ...holder, types: {}, workspace: false },
            { agent: id, provider: "key" },
          ),
        );
      const put = (key: string, as = principal) => send("PUT", "/provider-keys/key", { key }, as);
      expect(await put("wrong")).toMatchObject({
        status: 400,
        text: expect.stringContaining("not accepted by Sample"),
      });
      checked.setOffline(true);
      expect(await put("hidden-value")).toMatchObject({
        status: 503,
        text: expect.stringContaining("could not be reached"),
      });
      checked.setOffline(false);
      expect(await saved()).toEqual([]);
      expect(await usable()).toBe(false);
      expect((await put("sample")).status).toBe(200);
      const [key] = await saved();
      expect(key).toMatchObject({ agent: id, provider: "key", label: "Sample" });
      expect(await usable()).toBe(true);
      const listed = await send("GET");
      const state = { name: "key", label: "Sample", agents: ["Sample agent"] };
      expect(JSON.parse(listed.text)).toMatchObject({
        plugins: [{ id, installed: true }],
        accounts: [{ agent: id, label: "Mine" }],
        providers: [{ ...state, saved: true, state: "ready" }],
      });
      expect(JSON.parse(listed.text).accounts).toHaveLength(1);
      for (const role of ["member", "admin"] as const) {
        const other = { ...principal, userId: "bea", role };
        expect(JSON.parse((await send("GET", "", undefined, other)).text).providers).toEqual([
          { ...state, saved: false, state: "missing" },
        ]);
        expect((await send("DELETE", "/" + key!.id, undefined, other)).status).toBe(403);
        expect((await send("DELETE", "/provider-keys/key", undefined, other)).status).toBe(200);
        expect(await saved()).toEqual([key!]);
      }
      expect((await send("DELETE", "/" + key!.id)).text).toContain("under Providers");
      enabled = false;
      expect(await usable()).toBe(false);
      expect(await put("sample")).toMatchObject({
        status: 409,
        text: expect.stringContaining("No installed agent works with Sample."),
      });
      expect((await send("POST", "", { agent: id, label: "Later" })).status).toBe(404);
      expect(JSON.parse((await send("GET")).text)).toMatchObject({
        plugins: [{ id, installed: false }],
      });
      expect((await send("DELETE", "/provider-keys/key")).status).toBe(200);
      expect(await saved()).toEqual([]);
      expect(
        (await store.run((q) => readAgentCredentialSteps(q, secretsDir, key!.id)))?.blob ?? null,
      ).toBeNull();
      expect(listed.text + logged.join()).not.toMatch(/hidden-value|"sample"/);
      expect(logged.join()).toContain("Sample could not be reached");
    } finally {
      restore();
      rmSync(secretsDir, { recursive: true, force: true });
      await close();
    }
  });

  test("the same account routes accept a synthetic provider's token and store its ID", async () => {
    const { db, close } = await connect();
    const secretsDir = mkdtempSync(join(tmpdir(), "sample-sign-in-"));
    try {
      await withoutForeignKeys(db);
      await seed(db, (q) =>
        q.orm.insert(q.t.workspace).values({ id: "acme", name: "acme", createdAt: NOW }),
      );
      const account = await db.transaction((q) =>
        createAgentAccountSteps(q, {
          workspaceId: "acme",
          ownerUserId: "ada",
          agent: "codex",
          label: "Example",
          now: NOW,
        }),
      );
      const provider = createFakeAgentProvider("codex");
      const api = createAccountManagement({ store: db, secretsDir, providers: [provider] });
      const request = new Request(
        `http://localhost/api/runners/agent-accounts/${account.id}/token`,
        { method: "PUT", body: JSON.stringify({ token: "sample" }) },
      );
      expect((await api(request, principal))?.status).toBe(200);
      expect(await db.run((q) => agentAccountSignInMethodSteps(q, account.id))).toBe("plan");
    } finally {
      rmSync(secretsDir, { recursive: true, force: true });
      await close();
    }
  });

  test("a pasted Claude setup token is checked, stored centrally and bound to the owner's runners", async () => {
    const handle = await connect();
    const { db } = handle;
    const secretsDir = mkdtempSync(join(tmpdir(), "token-paste-"));
    try {
      await withoutForeignKeys(db);
      await seed(db, (q) =>
        q.orm
          .insert(q.t.workspace)
          .values({ id: "acme", linearOrganizationId: "org", name: "acme", createdAt: NOW }),
      );
      await seedRunner(db, "R1", { lastSeenAt: NOW - 5_000, ownerUserId: "ada" });
      await seedRunner(db, "R0", { lastSeenAt: NOW - 5_000, ownerUserId: "bea" });
      const accepted = new Set(["sk-ant-oat01-good"]);
      const api = createAccountManagement({
        store: db,
        secretsDir,
        now: () => NOW,
        providers: ownAgents(
          () => NOW,
          async (token) => accepted.has(token),
        ),
        agentAuth: {
          device: async () => {
            throw new Error("device sign-in started");
          },
        },
      });
      const send = (method: string, path: string, body?: unknown) =>
        api(
          new Request(`http://127.0.0.1:8787/api/runners/agent-accounts${path}`, {
            method,
            ...(body === undefined
              ? {}
              : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
          }),
          principal,
        ).then(async (response) => ({
          status: response!.status,
          body: (await response!.json()) as Record<string, unknown>,
        }));
      const claude = (await send("POST", "", { agent: "claude", label: "Pasted" })).body;
      expect(await send("POST", `/${claude.id}/sign-in`)).toEqual({
        status: 400,
        body: {
          error: "Claude signs in with a pasted setup token. Run claude setup-token and paste it.",
        },
      });
      const codex = (await send("POST", "", { agent: "codex", label: "Codex" })).body;
      expect(await send("POST", `/${codex.id}/sign-in`)).toEqual({
        status: 400,
        body: {
          error:
            "Codex signs in in the browser. Choose Sign in in Settings › Agent accounts and enter the code shown there.",
        },
      });
      expect((await send("POST", "", { agent: "grok", label: "Grok" })).status).toBe(404);
      await seed(
        db,
        (q) =>
          q.orm.insert(q.t.agentAccount).values({
            id: "old-grok",
            workspaceId: "acme",
            ownerUserId: "ada",
            agent: "grok",
            label: "Old",
            createdAt: NOW,
            updatedAt: NOW,
          }),
        (q) =>
          q.orm.insert(q.t.agentAccountCredential).values({
            accountId: "old-grok",
            agent: "grok",
            ciphertext: "",
            version: 1,
            updatedAt: NOW,
          }),
        (q) =>
          q.orm.insert(q.t.agentAccountBinding).values({
            id: "old-grok-R1",
            workspaceId: "acme",
            accountId: "old-grok",
            agent: "grok",
            runnerId: "R1",
            quotaScope: "account",
            createdAt: NOW,
          }),
        sealedCredentialSecret("old-grok", NOW),
      );
      const old = async () =>
        ((await send("GET", "")).body.accounts as { id: string }[]).find(
          (account) => account.id === "old-grok",
        );
      expect(await old()).toMatchObject({ agent: "grok", label: "Old", enabled: true });
      expect((await send("POST", "/old-grok/device")).status).toBe(404);
      expect(await send("DELETE", "/old-grok")).toMatchObject({ status: 200 });
      expect(await old()).toBeUndefined();
      const opencode = (await send("POST", "", { agent: "opencode", label: "OpenCode" })).body;
      expect(await send("POST", `/${opencode.id}/sign-in`)).toEqual({
        status: 400,
        body: {
          error:
            "OpenCode signs in in the browser. Choose Sign in in Settings › Agent accounts and enter the code shown there.",
        },
      });
      expect(await send("POST", `/${claude.id}/device`)).toEqual({
        status: 400,
        body: {
          error: "Claude accounts can't sign in with a browser sign-in. Use a setup token.",
        },
      });
      expect((await send("PUT", `/${claude.id}/token`, { token: "not-a-token" })).status).toBe(400);
      expect(await send("PUT", `/${claude.id}/token`, { token: "sk-ant-oat01-bad" })).toEqual({
        status: 400,
        body: { error: "This token was not accepted by Claude." },
      });
      expect(await send("PUT", `/${codex.id}/token`, { token: "sk-ant-oat01-good" })).toEqual({
        status: 400,
        body: {
          error: "Codex accounts can't sign in with a setup token. Use a browser sign-in.",
        },
      });
      expect(await db.run((q) => agentCredentialCiphertextSteps(q, String(codex.id)))).toBeNull();
      expect(await db.run((q) => agentCredentialCiphertextSteps(q, String(claude.id)))).toBeNull();
      expect(await send("PUT", `/${claude.id}/token`, { token: "sk-ant-oat01-good" })).toEqual({
        status: 200,
        body: { ok: true },
      });
      expect(await accountAuth(db, String(claude.id))).toBe("subscription");
      const stored = await db.run((q) =>
        readAgentCredentialSteps(q, secretsDir, String(claude.id)),
      );
      expect(stored?.runnerId).toBeNull();
      const files = JSON.parse(stored!.blob!) as { path: string; data: string }[];
      const token = JSON.parse(Buffer.from(files[0]!.data, "base64").toString());
      expect(files[0]!.path).toBe(".claude/paws-oauth.json");
      expect(token).toEqual({
        kind: "oauth_token",
        token: "sk-ant-oat01-good",
        createdAt: NOW,
        expiresAt: NOW + 365 * 86_400_000,
      });
      const setup = expect.objectContaining({
        id: claude.id,
        health: "healthy",
        credential: expect.objectContaining({ expiresAt: token.expiresAt }),
      });
      expect((await send("GET", "")).body.accounts).toContainEqual(setup);
      await db.run((q) => setAgentAccountSignInMethodSteps(q, String(claude.id), null));
      expect((await send("GET", "")).body.accounts).toContainEqual(setup);
      const bindings = await db.run((q) => listAgentBindingsSteps(q, "acme", String(claude.id)));
      expect(bindings.map((binding) => binding.runnerId)).toEqual(["R1"]);
    } finally {
      rmSync(secretsDir, { recursive: true, force: true });
      await handle.close();
    }
  });

  test("one saved key per provider works for every agent, next to the plan logins", async () => {
    const handle = await connect();
    const { db } = handle;
    const secretsDir = mkdtempSync(join(tmpdir(), "api-key-"));
    try {
      await withoutForeignKeys(db);
      await seed(db, (q) =>
        q.orm
          .insert(q.t.workspace)
          .values({ id: "acme", linearOrganizationId: "org", name: "acme", createdAt: NOW }),
      );
      await seedRunner(db, "R1", { lastSeenAt: NOW - 5_000, ownerUserId: "ada" });
      await seedRunner(db, "R0", { lastSeenAt: NOW - 5_000, ownerUserId: "bea" });
      const checked = testInferenceProviders(["sk-good", "sk-new"]);
      const { providers: inferenceProviders } = checked;
      const agents = ownAgents();
      let installed = agents.filter(({ definition }) => definition.name !== "opencode");
      const api = createAccountManagement({
        store: db,
        secretsDir,
        now: () => NOW,
        providers: agents,
        agents: () => installed,
        inferenceProviders,
      });
      const send = (method: string, path: string, body?: unknown) =>
        api(
          new Request(`http://127.0.0.1:8787/api/runners/agent-accounts${path}`, {
            method,
            ...(body === undefined
              ? {}
              : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
          }),
          principal,
        ).then(async (response) => ({
          status: response!.status,
          body: (await response!.json()) as Record<string, unknown>,
        }));
      const put = (provider: string, key: string) =>
        send("PUT", `/provider-keys/${provider}`, { key });
      const owner = { workspaceId: "acme", ownerUserId: "ada" };
      const saved = (provider?: string) =>
        db.run((q) => providerKeyAccountsSteps(q, owner, provider));
      const key = async (id: string) => {
        const stored = await db.run((q) => readAgentCredentialSteps(q, secretsDir, id));
        if (!stored?.blob) return null;
        const files = JSON.parse(stored.blob) as { path: string; data: string }[];
        expect(files.map((file) => file.path)).toEqual([".paws/api-key.json"]);
        return JSON.parse(Buffer.from(files[0]!.data, "base64").toString());
      };
      const plan = (await send("POST", "", { agent: "codex", label: "North" })).body;
      expect(await put("north", "sk-bad")).toEqual({
        status: 400,
        body: { error: "This key was not accepted by North." },
      });
      checked.setOffline(true);
      expect(await put("north", "sk-good")).toEqual({
        status: 503,
        body: { error: "North could not be reached to check the key. Try again." },
      });
      checked.setOffline(false);
      expect(await saved()).toEqual([]);
      for (const provider of ["north", "openai"])
        expect(await put(provider, "sk-good")).toEqual({ status: 200, body: { ok: true } });
      expect(checked.checks.at(-1)).toEqual({ provider: "openai", key: "sk-good" });
      const first = await saved();
      expect(first.map((row) => `${row.agent} ${row.provider} ${row.label}`).sort()).toEqual([
        "claude north North",
        "codex north North 2",
        "codex openai OpenAI",
      ]);
      for (const { agent, id } of first) {
        expect(await accountAuth(db, id)).toBe("api_key");
        expect(await key(id)).toEqual({ kind: "api_key", agent, key: "sk-good" });
        const bindings = await db.run((q) => listAgentBindingsSteps(q, "acme", id));
        expect(bindings.map((binding) => binding.runnerId)).toEqual(["R1"]);
      }

      installed = agents;
      const share = () =>
        shareProviderKeys({ store: db, secretsDir, inferenceProviders, agents: () => installed });
      await share();
      await share();
      const shared = await saved();
      expect(shared.map((row) => `${row.agent} ${row.provider}`).sort()).toEqual([
        "claude north",
        "codex north",
        "codex openai",
        "opencode north",
        "opencode openai",
      ]);
      expect((await put("north", "sk-new")).status).toBe(200);
      expect((await saved()).map(({ id }) => id)).toEqual(shared.map(({ id }) => id));
      for (const { id, provider } of shared)
        expect((await key(id)).key).toBe(provider === "north" ? "sk-new" : "sk-good");

      const listed = await send("GET", "");
      expect(JSON.stringify(listed.body)).not.toContain("sk-");
      expect(listed.body.accounts).toMatchObject([{ id: plan.id, agent: "codex" }]);
      expect(listed.body.providers).toMatchObject([
        { name: "anthropic", saved: false },
        { name: "openai", saved: true, agents: ["Codex", "OpenCode"] },
        { name: "north", saved: true, agents: ["Claude", "Codex", "OpenCode"] },
        { name: "south", saved: false },
      ]);

      const states = async () => {
        const { providers } = (await send("GET", "")).body;
        return (providers as { name: string; state: string }[]).map((row) => row.state);
      };
      const fail = async (provider: string, observed: object) => {
        const { id } = shared.find((row) => row.provider === provider)!;
        const [binding] = await db.run((q) => listAgentBindingsSteps(q, "acme", id));
        await db.run((q) =>
          recordAccountObservationSteps(q, {
            ...{ bindingId: binding!.id, source: "result", sourceId: `cmd-${provider}` },
            ...{ observedAt: NOW, now: NOW },
            ...observed,
          } as Parameters<typeof recordAccountObservationSteps>[1]),
        );
      };
      expect(await states()).toEqual(["missing", "ready", "ready", "missing"]);
      await fail("openai", { state: "exhausted", resetsAt: null });
      await fail("north", { state: "auth_required" });
      expect(await states()).toEqual(["missing", "used-up", "refused", "missing"]);
      for (const provider of ["north", "openai"])
        expect((await put(provider, "sk-good")).status).toBe(200);
      expect(await states()).toEqual(["missing", "ready", "ready", "missing"]);
      expect((await send("PUT", "/order", { agent: "codex", ids: [plan.id] })).status).toBe(200);
      let reads = 0;
      await createAccountUsage({
        store: db,
        secretsDir,
        now: () => NOW,
        provider: (name) => ({
          ...ownAgent(name),
          usage: async () => {
            reads++;
            return { state: "ok", limits: [] };
          },
        }),
      }).tick();
      expect(reads).toBe(0);
      expect((await send("DELETE", "/provider-keys/north")).status).toBe(200);
      for (const { id } of shared.filter((row) => row.provider === "north"))
        expect(await key(id)).toBeNull();
      expect((await saved()).map((row) => row.provider)).toEqual(["openai", "openai"]);
    } finally {
      rmSync(secretsDir, { recursive: true, force: true });
      await handle.close();
    }
  });

  test("a key from before providers is never used, stays saved and can be removed", async () => {
    const handle = await connect();
    const { db } = handle;
    const secretsDir = mkdtempSync(join(tmpdir(), "old-key-"));
    try {
      await withoutForeignKeys(db);
      await seed(db, (q) =>
        q.orm.insert(q.t.workspace).values({ id: "acme", name: "acme", createdAt: NOW }),
      );
      await seed(db, (q) =>
        q.orm.insert(q.t.workspaceMember).values({
          workspaceId: "acme",
          userId: "ada",
          role: "admin",
          source: "manual",
          active: 1,
          checkedAt: NOW,
        }),
      );
      const old = async (ownerUserId: string | null, signInMethod: string | null) => {
        const { id } = await db.transaction((q) =>
          createAgentAccountSteps(q, {
            workspaceId: "acme",
            ownerUserId: "ada",
            agent: "codex",
            label: `Old ${ownerUserId} ${signInMethod}`,
            now: NOW,
          }),
        );
        await seed(db, (q) =>
          q.orm
            .update(q.t.agentAccount)
            .set({ ownerUserId, auth: "api_key", signInMethod })
            .where(eq(q.t.agentAccount.id, id)),
        );
        await seed(
          db,
          (q) =>
            q.orm.insert(q.t.agentAccountCredential).values({
              accountId: id,
              agent: "codex",
              ciphertext: "",
              version: 1,
              updatedAt: NOW,
            }),
          sealedCredentialSecret(id, NOW),
        );
        return id;
      };
      const mine = [await old("ada", "api-key"), await old("ada", null)];
      const shared = await old(null, "api-key");
      const agents = ownAgents();
      const { providers: inferenceProviders } = testInferenceProviders([]);
      await shareProviderKeys({ store: db, secretsDir, inferenceProviders, agents: () => agents });
      const api = createAccountManagement({
        store: db,
        secretsDir,
        now: () => NOW,
        providers: agents,
        inferenceProviders,
      });
      const send = async (method: string, path: string, who = principal) => {
        const url = `http://localhost/api/runners/agent-accounts${path}`;
        const response = (await api(new Request(url, { method }), who))!;
        return {
          status: response.status,
          body: (await response.json()) as Record<string, unknown>,
        };
      };
      for (const provider of [undefined, "openai", "north"])
        for (const workspace of [false, true])
          expect(
            await db.run((q) =>
              ownerHasSignedInAgentAccountSteps(
                q,
                { workspaceId: "acme", ownerUserId: "ada", types: {}, workspace },
                { agent: "codex", ...(provider ? { provider } : {}) },
              ),
            ),
          ).toBe(false);
      const { accounts } = (await send("GET", "")).body as {
        accounts: Record<string, unknown>[];
      };
      expect(accounts.map(({ id, oldKey }) => ({ id, oldKey }))).toEqual(
        mine.map((id) => ({ id, oldKey: true })),
      );
      expect((await send("GET", "/payer")).body.oldKeys).toMatchObject([{ id: shared }]);
      const member = { ...principal, userId: "bea", role: "member" as const };
      for (const id of [...mine, shared])
        expect((await send("DELETE", `/${id}`, member)).status).toBe(403);
      for (const id of [...mine, shared]) expect((await send("DELETE", `/${id}`)).status).toBe(200);
      expect((await send("GET", "")).body.accounts).toEqual([]);
      for (const ownerUserId of ["ada", null])
        expect(
          await db.run((q) => oldKeyAccountsSteps(q, { workspaceId: "acme", ownerUserId })),
        ).toEqual([]);
    } finally {
      rmSync(secretsDir, { recursive: true, force: true });
      await handle.close();
    }
  });

  test("admins add, order, sign out and toggle extra usage on workspace agent accounts", async () => {
    const handle = await connect();
    const { db } = handle;
    try {
      await withoutForeignKeys(db);
      await seed(db, (q) =>
        q.orm
          .insert(q.t.workspace)
          .values({ id: "acme", linearOrganizationId: "org", name: "acme", createdAt: NOW }),
      );
      await seedRunner(db, "R0", { lastSeenAt: NOW - 5_000, ownerUserId: "bea" });
      await seedRunner(db, "R1", { lastSeenAt: NOW - 5_000, ownerUserId: "ada" });
      await seedRunner(db, "R2", { lastSeenAt: NOW - 5_000, ownerUserId: "ada" });
      await seed(db, (q) =>
        q.orm.insert(q.t.runnerHostStatus).values([
          { runnerId: "R0", runnerVersion: "9.0.0", reportedAt: NOW },
          { runnerId: "R1", runnerVersion: "0.1.0", reportedAt: NOW },
          { runnerId: "R2", runnerVersion: "9.0.0", reportedAt: NOW },
        ]),
      );
      const api = createAccountManagement({
        store: db,
        now: () => NOW,
        providers: ownAgents(() => NOW),
      });
      const send = (method: string, path: string, body?: unknown, who = principal) =>
        api(
          new Request(`http://127.0.0.1:8787/api/runners/agent-accounts${path}`, {
            method,
            ...(body === undefined
              ? {}
              : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
          }),
          who,
        ).then(async (response) => ({
          status: response!.status,
          body: (await response!.json()) as Answer,
        }));
      const work = (await send("POST", "", { agent: "claude", label: "Work" })).body;
      const second = await send("POST", "", { agent: "claude", label: "Home" });
      expect(second).toEqual({
        status: 409,
        body: {
          error: "This member already has a Claude account. Update its sign-in here instead.",
        } as unknown as Answer,
      });
      const home = await db.transaction((q) =>
        createAgentAccountSteps(q, {
          workspaceId: "acme",
          ownerUserId: "ada",
          agent: "claude",
          label: "Home",
          now: NOW,
        }),
      );
      expect((await db.run(duplicateAgentAccountsSteps)).map((row) => row.ownerUserId)).toEqual([
        "ada",
      ]);
      expect((await send("PUT", "/order", { agent: "claude", ids: [work.id] })).status).toBe(400);
      expect(
        (await send("PUT", "/order", { agent: "claude", ids: [home.id, work.id] })).status,
      ).toBe(200);
      expect((await send("PUT", `/${work.id}/extra-usage`, { extraUsage: true })).status).toBe(200);
      expect((await send("POST", `/${home.id}/sign-in`)).status).toBe(400);
      await seed(
        db,
        (q) =>
          q.orm.insert(q.t.agentAccountCredential).values({
            accountId: home.id,
            agent: "claude",
            ciphertext: "",
            version: 1,
            updatedAt: NOW - 60_000,
            runnerId: "R2",
          }),
        sealedCredentialSecret(home.id, NOW - 60_000),
      );
      await db.transaction((q) =>
        saveProviderUsageSteps(
          q,
          { id: work.id, workspaceId: "acme", agent: "claude" },
          [{ window: "5h", usedPercent: 100, resetsAt: NOW + 3_600_000 }],
          NOW,
        ),
      );
      const listed = await send("GET", "");
      expect(listed.body.canManage).toBe(true);
      expect(listed.body.accounts).toEqual([
        {
          id: home.id,
          agent: "claude",
          label: "Home",
          position: 1,
          extraUsage: false,
          enabled: true,
          signingIn: false,
          credential: { refreshedAt: NOW - 60_000, runner: "R2" },
          usage: null,
        },
        {
          id: work.id,
          agent: "claude",
          label: "Work",
          position: 2,
          extraUsage: true,
          enabled: true,
          signingIn: false,
          credential: null,
          usage: {
            limits: [{ window: "5h", usedPercent: 100, resetsAt: NOW + 3_600_000 }],
            observedAt: NOW,
            stale: false,
          },
        },
      ]);
      expect((await send("PUT", `/${work.id}/enabled`, { enabled: false })).status).toBe(200);
      expect((await send("GET", "")).body.accounts[1]?.enabled).toBe(false);
      expect((await send("PUT", `/${work.id}/enabled`, { enabled: true })).status).toBe(200);
      expect((await send("GET", "")).body.accounts[1]?.enabled).toBe(true);
      expect((await send("DELETE", `/${home.id}/credential`)).status).toBe(200);
      expect((await send("GET", "")).body.accounts[0]?.credential).toBeNull();
      const candidates = () =>
        db
          .run((q) => centralAgentAccountsSteps(q, "acme", "claude"))
          .then((rows) => rows.map((row) => row.id));
      expect(await candidates()).toEqual([]);
      const upload = (version: number) =>
        db.transaction((q) =>
          writeAgentCredentialCiphertextSteps(q, {
            accountId: home.id,
            runnerId: "R2",
            version,
            ciphertext: "late",
            now: NOW,
          }),
        );
      expect(await upload(2)).toBe("stale_version");
      expect(await upload(3)).toBe("written");
      expect(await candidates()).toEqual([home.id]);
      expect((await send("GET", "")).body.accounts[0]?.credential).toEqual({
        refreshedAt: NOW,
        runner: "R2",
      });
      const renamed = await send("PATCH", `/${work.id}`, { label: "Studio" });
      expect(renamed.status).toBe(200);
      expect(renamed.body).toMatchObject({ id: work.id, label: "Studio" });
      expect((await send("GET", "")).body.accounts.map((entry) => entry.label)).toEqual([
        "Home",
        "Studio",
      ]);
      expect((await send("PATCH", `/${work.id}`, { label: "Home" })).status).toBe(409);
      const member = { ...principal, userId: "bea", role: "member" as const };
      expect((await send("GET", "", undefined, member)).body.canManage).toBe(true);
      expect((await send("GET", "", undefined, member)).body.accounts).toEqual([]);
      const mine = await send("POST", "", { agent: "claude", label: "Mine" }, member);
      expect(mine.status).toBe(201);
      expect((await send("GET", "", undefined, member)).body.accounts.map((a) => a.id)).toEqual([
        mine.body.id,
      ]);
      expect(
        (await send("PUT", "/order", { agent: "claude", ids: [work.id, home.id] })).status,
      ).toBe(200);
      expect(
        (await send("PUT", "/order", { agent: "claude", ids: [mine.body.id] }, member)).status,
      ).toBe(200);
      for (const [method, path, body] of [
        ["PUT", "/order", { agent: "claude", ids: [work.id, home.id] }],
        ["PUT", `/${work.id}/extra-usage`, { extraUsage: false }],
        ["POST", `/${work.id}/sign-in`, undefined],
        ["DELETE", `/${work.id}/credential`, undefined],
        ["PUT", `/${work.id}/enabled`, { enabled: false }],
        ["PATCH", `/${work.id}`, { label: "Someone else" }],
        ["DELETE", `/${work.id}`, undefined],
      ] as const)
        expect((await send(method, path, body, member)).status).toBe(403);
      expect((await send("DELETE", `/${work.id}`)).status).toBe(200);
      expect((await send("GET", "")).body.accounts.map((a) => a.id)).toEqual([home.id]);
      expect(await candidates()).toEqual([home.id]);
    } finally {
      await handle.close();
    }
  });

  test("re-enabling a signed-in account binds active owner runners activated while disabled", async () => {
    const handle = await connect();
    const { db } = handle;
    try {
      await withoutForeignKeys(db);
      await seed(db, (q) =>
        q.orm
          .insert(q.t.workspace)
          .values({ id: "acme", linearOrganizationId: "org", name: "acme", createdAt: NOW }),
      );
      await seedRunner(db, "R1", { ownerUserId: "ada", status: "paused", lastSeenAt: NOW });
      const signedIn = await db.transaction((q) =>
        createAgentAccountSteps(q, {
          workspaceId: "acme",
          ownerUserId: "ada",
          agent: "claude",
          label: "SignedIn",
          now: NOW,
        }),
      );
      const unsigned = await db.transaction((q) =>
        createAgentAccountSteps(q, {
          workspaceId: "acme",
          ownerUserId: "ada",
          agent: "codex",
          label: "Unsigned",
          now: NOW,
        }),
      );
      await seed(
        db,
        (q) =>
          q.orm.insert(q.t.agentAccountCredential).values({
            accountId: signedIn.id,
            agent: "claude",
            ciphertext: "",
            version: 1,
            updatedAt: NOW,
            runnerId: null,
          }),
        sealedCredentialSecret(signedIn.id, NOW),
      );
      const api = createAccountManagement({
        store: db,
        now: () => NOW,
        providers: ownAgents(() => NOW),
      });
      const putEnabled = (id: string, enabled: boolean) =>
        api(
          new Request(`http://127.0.0.1:8787/api/runners/agent-accounts/${id}/enabled`, {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ enabled }),
          }),
          principal,
        );
      expect((await putEnabled(signedIn.id, false))!.status).toBe(200);
      expect((await putEnabled(unsigned.id, false))!.status).toBe(200);
      await db.transaction((q) =>
        updateRunnerStatusSteps(q, {
          workspaceId: "acme",
          userId: "ada",
          runnerId: "R1",
          status: "active",
          now: NOW,
        }),
      );
      expect(await db.run((q) => listAgentBindingsSteps(q, "acme", signedIn.id))).toEqual([]);
      expect((await putEnabled(signedIn.id, true))!.status).toBe(200);
      expect((await putEnabled(unsigned.id, true))!.status).toBe(200);
      expect(
        (await db.run((q) => listAgentBindingsSteps(q, "acme", signedIn.id))).map(
          (b) => b.runnerId,
        ),
      ).toEqual(["R1"]);
      expect(await db.run((q) => listAgentBindingsSteps(q, "acme", unsigned.id))).toEqual([]);
    } finally {
      await handle.close();
    }
  });

  test("enabling extra usage resets binding-scoped quota", async () => {
    const handle = await connect();
    const { db } = handle;
    try {
      await withoutForeignKeys(db);
      await seed(db, (q) =>
        q.orm
          .insert(q.t.workspace)
          .values({ id: "acme", linearOrganizationId: "org", name: "acme", createdAt: NOW }),
      );
      await seedRunner(db, "R1", { ownerUserId: "ada", status: "active", lastSeenAt: NOW });
      const account = await db.transaction((q) =>
        createAgentAccountSteps(q, {
          workspaceId: "acme",
          ownerUserId: "ada",
          agent: "claude",
          label: "Work",
          now: NOW,
        }),
      );
      const unknownScope = await db.transaction((q) =>
        bindAgentAccountSteps(q, {
          workspaceId: "acme",
          userId: "ada",
          accountId: account.id,
          runnerId: "R1",
          now: NOW,
        }),
      );
      await db.transaction(function* (q) {
        yield* q.exec(
          q.orm
            .update(q.t.agentAccountBinding)
            .set({ quotaScope: "unknown" })
            .where(eq(q.t.agentAccountBinding.id, unknownScope.id)),
        );
        yield* recordAccountObservationSteps(q, {
          bindingId: unknownScope.id,
          source: "result",
          sourceId: "cmd-1",
          observedAt: NOW - 60_000,
          now: NOW - 60_000,
          state: "exhausted",
          resetsAt: NOW + 3_600_000,
        });
      });
      const api = createAccountManagement({
        store: db,
        now: () => NOW,
        providers: ownAgents(() => NOW),
      });
      const response = await api(
        new Request(`http://127.0.0.1:8787/api/runners/agent-accounts/${account.id}/extra-usage`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ extraUsage: true }),
        }),
        principal,
      );
      expect(response!.status).toBe(200);
      const quotaRows = await db.run((q) =>
        q.all(
          q.orm
            .select({
              scopeId: q.t.agentAccountHealth.scopeId,
              nextCheckAt: q.t.agentAccountHealth.nextCheckAt,
            })
            .from(q.t.agentAccountHealth)
            .where(eq(q.t.agentAccountHealth.kind, "quota")),
        ),
      );
      const byScope = new Map(quotaRows.map((row) => [row.scopeId, row.nextCheckAt]));
      expect(byScope.get(unknownScope.id)).toBe(NOW);
    } finally {
      await handle.close();
    }
  });
});
