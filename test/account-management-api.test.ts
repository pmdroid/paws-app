import { ownAgent, ownAgents } from "./plugin-sources";
import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { createFakeAgentProvider } from "../src/plugins";
import { createAccountManagement } from "../src/account-management";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAccountUsage, fakeApiKeyProvider } from "../src/agent-auth";
import { readAgentCredentialSteps, writeAgentCredentialSteps } from "../src/credentials";
import {
  agentCredentialCiphertextSteps,
  agentAccountSignInMethodSteps,
  agentAccountRouteSteps,
  bindAgentAccountSteps,
  centralAgentAccountsSteps,
  createAgentAccountSteps,
  duplicateAgentAccountsSteps,
  listAgentBindingsSteps,
  recordAccountObservationSteps,
  ownerHasSignedInAgentAccountSteps,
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
      for (const action of ["google-sign-in", "sign-in", "extra-usage"])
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

  test("a member runs a plugin agent on their own checked API key, and nobody else can change it", async () => {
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
      let offline = false;
      const store = postgresDb(db.orm, () =>
        enabled ? new Map([[id, "Sample agent"]]) : undefined,
      );
      const base = createFakeAgentProvider();
      const provider = {
        ...base,
        signIns: base.signIns.map((method) =>
          method.kind === "api-key"
            ? {
                ...method,
                check: async (key: string) => {
                  if (offline) throw new Error("Refused key " + key);
                  return method.check(key);
                },
              }
            : method,
        ),
      };
      const api = createAccountManagement({
        store,
        secretsDir,
        now: () => NOW,
        plugins: () => provider,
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
      const account = "/" + JSON.parse(created.text).id;
      const saved = () =>
        store.run((q) => readAgentCredentialSteps(q, secretsDir, account.slice(1)));
      const holder = { workspaceId: "acme", ownerUserId: "ada", types: {}, workspace: false };
      const usable = () =>
        store.run((q) =>
          ownerHasSignedInAgentAccountSteps(q, holder, { agent: id, provider: "key" }),
        );
      expect(await send("PUT", account + "/api-key", { key: "wrong" })).toMatchObject({
        status: 400,
        text: expect.stringContaining("not accepted by Sample"),
      });
      offline = true;
      expect(await send("PUT", account + "/api-key", { key: "hidden-value" })).toMatchObject({
        status: 503,
        text: expect.stringContaining("could not be reached"),
      });
      offline = false;
      expect(await saved()).toBeNull();
      expect(await usable()).toBe(false);
      expect((await send("PUT", account + "/api-key", { key: "sample" })).status).toBe(200);
      expect(await saved()).toMatchObject({ agent: id, version: 1 });
      expect(await usable()).toBe(true);
      const listed = await send("GET");
      expect(JSON.parse(listed.text)).toMatchObject({
        plugins: [{ id, installed: true, keyVendor: "Sample" }],
        accounts: [{ agent: id, auth: "api_key", usage: { unavailable: "Billed per use" } }],
      });
      for (const role of ["member", "admin"] as const) {
        const other = { ...principal, userId: "bea", role };
        expect((await send("PUT", account + "/api-key", { key: "sample" }, other)).status).toBe(
          403,
        );
        expect((await send("DELETE", account, undefined, other)).status).toBe(403);
      }
      enabled = false;
      expect(await usable()).toBe(false);
      expect((await send("PUT", account + "/api-key", { key: "sample" })).status).toBe(404);
      expect((await send("POST", "", { agent: id, label: "Later" })).status).toBe(404);
      expect(JSON.parse((await send("GET")).text)).toMatchObject({
        plugins: [{ id, installed: false }],
      });
      expect((await send("DELETE", account)).status).toBe(200);
      expect((await saved())?.blob ?? null).toBeNull();
      expect(listed.text + logged.join()).not.toMatch(/hidden-value|"sample"/);
      expect(logged.join()).toContain("Sample agent could not be reached");
    } finally {
      restore();
      rmSync(secretsDir, { recursive: true, force: true });
      await close();
    }
  });

  test("the same account routes accept a synthetic provider's token and key and store their IDs", async () => {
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
      for (const [path, body, id] of [
        ["token", { token: "sample" }, "plan"],
        ["api-key", { key: "sample" }, "key"],
      ] as const) {
        const request = new Request(
          "http://localhost/api/runners/agent-accounts/" + account.id + "/" + path,
          { method: "PUT", body: JSON.stringify(body) },
        );
        expect((await api(request, principal))?.status).toBe(200);
        expect(await db.run((q) => agentAccountSignInMethodSteps(q, account.id))).toBe(id);
      }
    } finally {
      rmSync(secretsDir, { recursive: true, force: true });
      await close();
    }
  });

  test.each(["claude", "codex"] as const)(
    "%s keys follow the stored vendor and revision",
    async (agent) => {
      const { db, close } = await connect();
      const secretsDir = mkdtempSync(join(tmpdir(), "account-route-"));
      try {
        await withoutForeignKeys(db);
        await seed(db, (q) =>
          q.orm.insert(q.t.workspace).values({ id: "acme", name: "acme", createdAt: NOW }),
        );
        const { id } = await db.transaction((q) =>
          createAgentAccountSteps(q, {
            workspaceId: "acme",
            ownerUserId: "ada",
            agent,
            label: "One",
            now: NOW,
          }),
        );
        const x = "example/one:free";
        const y = "example/two:free";
        const checks = fakeApiKeyProvider(["first", "second", "native"]);
        const checking = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        let pause = false;
        const options = {
          store: db,
          secretsDir,
          providers: ownAgents(undefined, undefined, async (url, init) => {
            if (pause) {
              checking.resolve();
              await resume.promise;
            }
            return checks.request(url, init);
          }),
        };
        const route = () => db.run((q) => agentAccountRouteSteps(q, id));
        const credential = () => db.run((q) => agentCredentialCiphertextSteps(q, id));
        const put = async (body: unknown, enabled = true) => {
          const api = createAccountManagement({
            ...options,
            openRouterModelAllowed: enabled
              ? (client, model) => client === agent && [x, y].includes(model)
              : undefined,
          });
          const result = await api(
            new Request("http://localhost/api/runners/agent-accounts/" + id + "/api-key", {
              method: "PUT",
              body: JSON.stringify(body),
            }),
            principal,
          );
          return result!.status;
        };
        const first = { key: "first", method: "openrouter", model: x, revision: 0 };
        expect(await put(first, false)).toBe(503);
        expect(await put({ ...first, baseUrl: "https://example.invalid" })).toBe(400);
        expect(await put({ ...first, model: "example/paid" })).toBe(400);
        expect(checks.calls).toHaveLength(0);
        expect(await credential()).toBeNull();
        expect(await put(first)).toBe(200);
        expect(await route()).toMatchObject({ method: "openrouter", model: x, revision: 1 });
        const original = await credential();
        expect(await put({ key: "second" }, false)).toBe(503);
        expect(await put({ key: "second", revision: 0 })).toBe(409);
        expect(checks.calls).toHaveLength(1);
        expect(await put({ key: "invalid", revision: 1 })).toBe(400);
        pause = true;
        const delayed = put({ key: "second", revision: 1 });
        await checking.promise;
        expect(await put({ model: y, revision: 1 })).toBe(200);
        resume.resolve();
        expect(await delayed).toBe(409);
        pause = false;
        expect(await credential()).toEqual(original);
        expect(await route()).toMatchObject({ method: "openrouter", model: y, revision: 2 });
        expect(await put({ key: "second", revision: 2 })).toBe(200);
        expect(await route()).toMatchObject({ method: "openrouter", model: y, revision: 3 });
        expect((await credential())?.version).toBe(2);
        expect(checks.calls.map((request) => request.url)).toEqual(
          Array(4).fill("https://openrouter.ai/api/v1/key"),
        );
        expect(await put({ key: "native", method: "api-key", revision: 3 })).toBe(200);
        expect(await route()).toMatchObject({ method: "api-key", model: null, revision: 4 });
        expect(new URL(checks.calls[4]!.url).hostname).toBe(
          agent === "claude" ? "api.anthropic.com" : "api.openai.com",
        );
      } finally {
        rmSync(secretsDir, { recursive: true, force: true });
        await close();
      }
    },
  );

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
          error:
            "Claude accounts can't sign in with a browser sign-in. Use a setup token or an API key.",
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
          error:
            "Codex accounts can't sign in with a setup token. Use a browser sign-in or an API key.",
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

  test("an API key is checked with the provider, stored centrally and bound to the owner's runners", async () => {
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
      const provider = fakeApiKeyProvider(["sk-good"]);
      const api = createAccountManagement({
        store: db,
        secretsDir,
        now: () => NOW,
        providers: ownAgents(undefined, undefined, provider.request),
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
      const codex = (await send("POST", "", { agent: "codex", label: "Key" })).body;
      const id = String(codex.id);
      expect(await send("PUT", `/${id}/api-key`, { key: "sk-bad" })).toEqual({
        status: 400,
        body: { error: "This key was not accepted by OpenAI." },
      });
      provider.setOffline(true);
      expect(await send("PUT", `/${id}/api-key`, { key: "sk-good" })).toEqual({
        status: 503,
        body: { error: "OpenAI could not be reached to check the key. Try again." },
      });
      provider.setOffline(false);
      expect(await db.run((q) => agentCredentialCiphertextSteps(q, id))).toBeNull();
      expect(await db.run((q) => listAgentBindingsSteps(q, "acme", id))).toEqual([]);
      expect(await send("PUT", `/${id}/api-key`, { key: "sk-good" })).toEqual({
        status: 200,
        body: { ok: true },
      });
      expect(await accountAuth(db, id)).toBe("api_key");
      expect(provider.calls.at(-1)).toEqual({
        url: "https://api.openai.com/v1/models",
        headers: { Authorization: "Bearer sk-good" },
      });
      const stored = await db.run((q) => readAgentCredentialSteps(q, secretsDir, id));
      const files = JSON.parse(stored!.blob!) as { path: string; data: string }[];
      expect(files.map((file) => file.path)).toEqual([".paws/api-key.json"]);
      expect(JSON.parse(Buffer.from(files[0]!.data, "base64").toString())).toEqual({
        kind: "api_key",
        agent: "codex",
        key: "sk-good",
      });
      const bindings = await db.run((q) => listAgentBindingsSteps(q, "acme", id));
      expect(bindings.map((binding) => binding.runnerId)).toEqual(["R1"]);
      await seed(db, (q) =>
        q.orm
          .update(q.t.agentAccount)
          .set({ auth: "subscription" })
          .where(eq(q.t.agentAccount.id, id)),
      );
      const listed = await send("GET", "");
      expect(await accountAuth(db, id)).toBe("api_key");
      expect(JSON.stringify(listed.body)).not.toContain("sk-good");
      expect((listed.body.accounts as Record<string, unknown>[])[0]).toMatchObject({
        id,
        auth: "api_key",
        usage: { limits: [], observedAt: NOW, unavailable: "Billed per use" },
      });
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
      expect((await send("DELETE", `/${id}/credential`)).status).toBe(200);
      expect(
        ((await send("GET", "")).body.accounts as Record<string, unknown>[])[0]?.credential,
      ).toBeNull();
      expect((await send("PUT", `/${id}/api-key`, { key: "sk-good" })).status).toBe(200);
      expect((await send("DELETE", `/${id}`)).status).toBe(200);
      expect((await db.run((q) => readAgentCredentialSteps(q, secretsDir, id)))?.blob).toBeNull();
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
