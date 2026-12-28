import { factsOf } from "./agent-facts";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAccountManagement } from "../src/account-management";
import { createAgentAuth, guardedProvider } from "../src/agent-auth";
import { readAgentCredentialSteps } from "../src/credentials";
import { postgresDb, readAgentAuthSteps } from "../src/db";
import { setJournalSink } from "../src/journal";
import {
  createFakeAgentProvider,
  type AgentCredential,
  type AgentDeviceResult,
  type AgentDeviceSignIn,
  type AgentProvider,
} from "../src/plugins";
import type { WorkspacePrincipal } from "../src/workspace";
import { tempStore } from "./pglite";
import { seed, withoutForeignKeys } from "./pglite-fixtures";

const START = 1_800_000_000_000;
const HOUR = 3_600_000;
const ada: WorkspacePrincipal = {
  workspaceId: "acme",
  userId: "ada",
  role: "member",
  authenticatedAt: START,
  teamIds: [],
};
const credential = (token: string, expiresAt: number): AgentCredential => ({
  files: [{ path: "sample.json", data: Buffer.from(token).toString("base64") }],
  expiresAt,
});

async function setup() {
  const { db, close } = await tempStore();
  const secretsDir = mkdtempSync(join(tmpdir(), "plugin-sign-in-"));
  const logged: string[] = [];
  const restore = setJournalSink((line) => logged.push(line));
  let time = START;
  let on = true;
  let failure: string | null = null;
  let refused = false;
  let answer: AgentDeviceResult = { state: "pending" };
  const refreshed: AgentCredential[] = [];
  const attempt = () => {
    if (failure) throw new Error(failure);
  };
  const device: AgentDeviceSignIn = {
    kind: "device",
    id: "plan",
    label: "Sample plan",
    description: "Uses the sample plan.",
    link: { label: "Sample guide", url: "https://sample.test/plan" },
    async start() {
      attempt();
      return {
        deviceId: "device-secret",
        userCode: "ABCD",
        verificationUri: "https://sample.test/device",
        intervalSeconds: 5,
        expiresAt: time + 600_000,
      };
    },
    async poll() {
      attempt();
      return answer;
    },
    async refresh(current) {
      attempt();
      if (refused) return { state: "refused" };
      refreshed.push(current);
      return credential("refresh-secret-2", time + HOUR);
    },
    runnerFiles: () => [],
  };
  const base = createFakeAgentProvider();
  const providers = new Map<string, AgentProvider>([
    ["sample-agent", { ...base, signIns: [device] }],
    ["token-agent", createFakeAgentProvider("token-agent")],
    [
      "key-agent",
      {
        ...createFakeAgentProvider("key-agent"),
        signIns: [],
        defaultSignIn: {},
        inference: { ownProvider: "sample", protocols: ["openai-chat"] },
      },
    ],
  ]);
  const store = postgresDb(db.orm, () => factsOf(...(on ? providers.values() : [])));
  await withoutForeignKeys(db);
  await seed(db, (q) =>
    q.orm.insert(q.t.workspace).values({ id: "acme", name: "Acme", createdAt: START }),
  );
  const now = () => time;
  const auth = createAgentAuth({
    store,
    secretsDir,
    now,
    providers: [],
    plugins: (id) => (on ? providers.get(id) : undefined),
  });
  const api = createAccountManagement({
    store,
    secretsDir,
    now,
    agentAuth: auth,
    plugins: (id) => providers.get(id),
  });
  const answers: string[] = [];
  const send = async (method: string, path = "", body?: unknown, as = ada) => {
    const response = (await api(
      new Request("http://localhost/api/runners/agent-accounts" + path, {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      as,
    ))!;
    const text = await response.text();
    answers.push(text);
    return { status: response.status, body: JSON.parse(text) };
  };
  const add = async (agent = "sample-agent") =>
    (await send("POST", "", { agent })).body.id as string;
  return {
    send,
    add,
    providers,
    store,
    auth,
    refreshed,
    said: () => answers.join() + logged.join(),
    saved: (id: string) => store.run((q) => readAgentCredentialSteps(q, secretsDir, id)),
    state: async (id: string) => JSON.parse((await store.run((q) => readAgentAuthSteps(q, id)))!),
    fail: (message: string | null) => (failure = message),
    refuse: () => (refused = true),
    answer: (next: AgentDeviceResult) => (answer = next),
    turn: (value: boolean) => (on = value),
    advance: (ms: number) => (time += ms),
    async signIn(id: string) {
      expect((await send("POST", `/${id}/device`)).status).toBe(200);
      answer = { state: "signed-in", credential: credential("refresh-secret-1", time + HOUR) };
      time += 5000;
      expect((await send("GET", `/${id}/device`)).body).toEqual({ state: "signed-in" });
    },
    async close() {
      restore();
      rmSync(secretsDir, { recursive: true, force: true });
      await close();
    },
  };
}

test("a member signs in to a plugin agent with a device code, and only they can", async () => {
  const s = await setup();
  try {
    const id = await s.add();
    for (const role of ["member", "admin"] as const)
      expect(
        (await s.send("POST", `/${id}/device`, undefined, { ...ada, userId: "bea", role })).status,
      ).toBe(403);
    await s.signIn(id);
    expect(await s.saved(id)).toMatchObject({ agent: "sample-agent", version: 1 });
    const listed = (await s.send("GET")).body;
    expect(listed.plugins).toContainEqual({
      id: "sample-agent",
      label: "Sample agent",
      installed: true,
      signIn: "device",
    });
    expect(listed.plugins.find((p: { id: string }) => p.id === "key-agent")).not.toHaveProperty(
      "signIn",
    );
    expect(listed.accounts[0].credential).not.toBeNull();
    expect(listed.accounts[0].auth).toBeUndefined();
    expect(s.said()).not.toMatch(/refresh-secret|device-secret/);
  } finally {
    await s.close();
  }
});

test("a plugin agent can't use the browser sign-in of Paws' own agents", async () => {
  const s = await setup();
  try {
    const id = await s.add();
    let started = 0;
    s.providers.set("sample-agent", {
      ...createFakeAgentProvider(),
      defaultSignIn: { subscription: "browser" },
      signIns: [
        {
          kind: "browser",
          id: "browser",
          label: "Browser",
          description: "Signs in on a page.",
          link: { label: "About it", url: "https://sample.example/browser" },
          async start() {
            started += 1;
            return { url: "https://sample.example", flow: null };
          },
          finish: async () => ({ state: "refused", message: "No", canRetry: false }),
          refresh: async () => ({ state: "refused" }),
          runnerFiles: () => [],
        },
      ],
    });
    for (const method of ["POST", "PUT"])
      expect((await s.send(method, `/${id}/browser-sign-in`, {})).status).toBeGreaterThanOrEqual(
        400,
      );
    expect(started).toBe(0);
    const { plugins } = (await s.send("GET")).body;
    const shown = plugins.find((plugin: { id: string }) => plugin.id === "sample-agent");
    expect(shown).not.toHaveProperty("signIn");
  } finally {
    await s.close();
  }
});

test("denied, expired and unreachable plugin sign-ins store nothing and leak nothing", async () => {
  const s = await setup();
  try {
    const id = await s.add();
    for (const state of ["denied", "expired"] as const) {
      s.answer({ state });
      await s.send("POST", `/${id}/device`);
      s.advance(5000);
      expect((await s.send("GET", `/${id}/device`)).body).toEqual({ state });
    }
    s.fail("vendor said leaked-token");
    expect(await s.send("POST", `/${id}/device`)).toEqual({
      status: 503,
      body: { error: "Sample agent could not be reached. Try again." },
    });
    expect(await s.saved(id)).toBeNull();
    expect(s.said()).not.toMatch(/leaked-token|device-secret/);
  } finally {
    await s.close();
  }
});

test("a plugin sign-in refreshes near expiry, and a refused refresh marks only its account", async () => {
  const s = await setup();
  try {
    const id = await s.add();
    await s.signIn(id);
    await s.auth.tick();
    expect(s.refreshed).toHaveLength(0);
    s.advance(HOUR - 300_000);
    s.turn(false);
    await s.auth.tick();
    expect(s.refreshed).toHaveLength(0);
    expect((await s.saved(id))?.version).toBe(1);
    s.turn(true);
    await Promise.all([s.auth.tick(), s.auth.tick()]);
    expect(s.refreshed).toHaveLength(1);
    expect((await s.saved(id))?.version).toBe(2);
    const other = await s.add("token-agent");
    expect((await s.send("PUT", `/${other}/token`, { token: "sample" })).status).toBe(200);
    s.advance(HOUR);
    s.fail("unreachable leaked-token");
    await s.auth.tick();
    expect(await s.state(id)).toMatchObject({ health: "ok", failures: 1 });
    s.fail(null);
    s.refuse();
    s.advance(60_000);
    await s.auth.tick();
    expect(await s.state(id)).toMatchObject({ health: "auth-expired", failures: 2 });
    const accounts = (await s.send("GET")).body.accounts as { id: string; credential: unknown }[];
    expect(accounts.find((a) => a.id === id)?.credential).toBeNull();
    expect(accounts.find((a) => a.id === other)?.credential).not.toBeNull();
    expect(s.said()).not.toContain("leaked-token");
  } finally {
    await s.close();
  }
});

test("a pasted plugin token is checked, and an undeclared sign-in is refused", async () => {
  const s = await setup();
  try {
    const id = await s.add("token-agent");
    expect((await s.send("PUT", `/${id}/token`, { token: "wrong" })).status).toBe(400);
    expect(await s.saved(id)).toBeNull();
    expect((await s.send("POST", `/${id}/device`)).status).toBe(400);
    expect((await s.send("POST", "", { agent: "key-agent" })).body.error).toContain(
      "Save a key under Providers",
    );
  } finally {
    await s.close();
  }
});

test("a plugin sign-in that hangs or answers with the wrong shape ends as unreachable", async () => {
  const sample = createFakeAgentProvider();
  for (const check of [() => new Promise<never>(() => {}), async () => ({ files: "x" }) as never]) {
    const provider = guardedProvider(
      {
        ...sample,
        signIns: [{ ...sample.signIns[0]!, check } as AgentProvider["signIns"][number]],
      },
      20,
    );
    const [method] = provider.signIns;
    if (method?.kind !== "token") throw new Error("Expected a token sign-in");
    expect(method.check("sample")).rejects.toThrow("Sample agent could not be reached");
  }
});

test("only an owner's stored token method can report expiry while its plugin is installed", async () => {
  const s = await setup();
  try {
    const agent = "token-agent";
    const id = await s.add(agent);
    expect((await s.send("PUT", `/${id}/token`, { token: "sample" })).status).toBe(200);
    const before = await s.saved(id);
    const provider = s.providers.get(agent)!;
    const method = provider.signIns[0]!;
    if (method.kind !== "token") throw new Error("Expected token method");
    const calls: string[] = [];
    method.tokenHealth = ({ files }, now) => {
      calls.push(files[0]!.path);
      return { health: "expiring", expiresAt: now - 1 };
    };
    const replacement = {
      ...method,
      id: "new",
      tokenHealth: () => {
        calls.push("wrong method");
        return null;
      },
    };
    s.providers.set(agent, {
      ...provider,
      defaultSignIn: { subscription: "new" },
      signIns: [replacement, method],
    });
    const list = async (user = ada) => (await s.send("GET", "", undefined, user)).body.accounts;
    expect(await list({ ...ada, userId: "bea", role: "admin" })).toEqual([]);
    expect(await list()).toMatchObject([
      { id, health: "expiring", credential: { expiresAt: START - 1 } },
    ]);
    expect((await s.send("PUT", `/${id}/enabled`, { enabled: false })).status).toBe(200);
    expect(await list()).toMatchObject([
      { id, enabled: false, credential: { refreshedAt: START } },
    ]);
    expect((await s.send("PUT", `/${id}/enabled`, { enabled: true })).status).toBe(200);
    s.turn(false);
    const missing = [
      { id, credential: { refreshedAt: START }, usage: { unavailable: "Agent not installed" } },
    ];
    expect(await list()).toMatchObject(missing);
    s.turn(true);
    s.providers.set(agent, { ...provider, signIns: [replacement] });
    expect(await list()).toMatchObject(missing);
    s.providers.set(agent, createFakeAgentProvider("wrong-agent"));
    expect(await list()).toMatchObject(missing);
    expect(calls).toEqual(["sample.json"]);
    s.providers.set(agent, provider);
    method.tokenHealth = () => {
      throw new Error("secret-error");
    };
    expect(await list()).toMatchObject([{ id, credential: { refreshedAt: START } }]);
    expect(s.said()).not.toContain("secret-error");
    expect(await s.saved(id)).toEqual(before);
  } finally {
    await s.close();
  }
});

test("a changed plugin default does not renew what another sign-in stored", async () => {
  const s = await setup();
  try {
    const id = await s.add();
    await s.signIn(id);
    const provider = s.providers.get("sample-agent")!;
    const replacement = { ...provider.signIns[0]!, id: "new" };
    s.providers.set("sample-agent", {
      ...provider,
      defaultSignIn: { ...provider.defaultSignIn, subscription: "new" },
      signIns: [replacement],
    });
    s.advance(HOUR);
    await s.auth.tick();
    expect(s.refreshed).toHaveLength(0);
    expect((await s.saved(id))?.version).toBe(1);
    expect((await s.state(id)).state).toBe("signed-in");
    s.providers.set("sample-agent", provider);
    await s.auth.tick();
    expect(s.refreshed).toHaveLength(1);
  } finally {
    await s.close();
  }
});
