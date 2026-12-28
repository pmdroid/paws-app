import {
  ownAgent,
  ownAgents,
  createClaudeProvider,
  createCodexProvider,
} from "../../test/plugin-sources";
import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tempStore } from "../../test/pglite";
import { FakeClock } from "../core";
import { bindingReadinessSteps } from "../runner-placement";
import { seed } from "../../test/pglite-fixtures";
import {
  agentAccountSignInMethodSteps,
  setAgentAccountSignInMethodSteps,
  readAgentAuthSteps,
  writeAgentAuthSteps,
  providerUsageSteps,
  agentCredentialCiphertextSteps,
  createAgentAccountSteps,
  bindAgentAccountSteps,
  bindingAccountHealthSteps,
  centralAgentAccountsSteps,
  agentAccountOverviewSteps,
} from "../db";
import {
  readAgentCredentialSteps,
  readSecretFile,
  writeAgentCredentialSteps,
} from "../credentials";
import { createAccountUsage, createAgentAuth } from "./index";
import { agentSignIn, type AgentProvider, type AgentUsageResult } from "../plugins";
import { fakeCodexOAuth } from "./fake";
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function setup(signedIn = false, agent: "codex" | "claude" = "codex") {
  let time = 1_800_000_000_000;
  const now = () => time;
  const { db, close } = await tempStore();
  cleanup.push(close);
  const dir = mkdtempSync(join(tmpdir(), "agent-auth-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const fake = fakeCodexOAuth(now);
  cleanup.push(fake.close);
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workspace)
      .values({ id: "workspace", linearOrganizationId: "org", name: "Workspace", createdAt: time }),
  );
  await seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.workspaceUser)
        .values({ id: "user", linearUserId: "user", name: "User", email: "user@test.invalid" }),
    (q) =>
      q.orm.insert(q.t.workspaceMember).values({
        workspaceId: "workspace",
        userId: "user",
        role: "owner",
        source: "manual",
        active: 1,
        checkedAt: time,
      }),
  );
  const account = await db.transaction((q) =>
    createAgentAccountSteps(q, {
      ownerUserId: "user",
      workspaceId: "workspace",
      agent,
      label: "Codex",
      now: time,
    }),
  );
  const auth = createAgentAuth({
    store: db,
    secretsDir: dir,
    providers: [createCodexProvider(fake.issuer, now)],
    now,
  });
  if (signedIn) {
    await auth.device("workspace", account.id, true);
    fake.approve();
    time += 5000;
    await auth.device("workspace", account.id, false);
  }
  return {
    db,
    dir,
    fake,
    auth,
    id: account.id,
    now,
    advance: (ms: number) => {
      time += ms;
    },
  };
}
function claudeTokenMethod(now: () => number) {
  const provider = createClaudeProvider(now, async () => true);
  const method = agentSignIn(provider, "subscription");
  if (method.kind !== "token") throw new Error("Expected a token method");
  return method;
}
test("the token method reports the renewal window without inspecting a CLI login", async () => {
  const NOW = 1_800_000_000_000;
  const method = claudeTokenMethod(() => NOW);
  const credential = (await method.check("sk-ant-oat01-fake"))!;
  const warning = credential.expiresAt - 14 * 86_400_000;
  expect(method.tokenHealth!(credential, warning - 1)?.health).toBe("healthy");
  expect(method.tokenHealth!(credential, warning)).toEqual({
    health: "expiring",
    expiresAt: credential.expiresAt,
  });
  const files = [{ path: ".claude/.credentials.json", data: "e30=" }];
  expect(method.tokenHealth!({ files, expiresAt: 0 }, NOW)).toBeNull();
});

test("usage skips missing methods, and methods removed mid-read", async () => {
  const s = await setup(true);
  const raw = () => s.db.run((q) => readAgentAuthSteps(q, s.id));
  const before = await raw();
  let calls = 0;
  const base = createCodexProvider(s.fake.issuer, s.now);
  const provider: AgentProvider = {
    ...base,
    signIns: [base.signIns[1]],
    async usage() {
      calls++;
      provider.signIns = [base.signIns[1]];
      return { state: "sign-in-refused", retryAfterMs: 0 };
    },
  };
  const options = { store: s.db, secretsDir: s.dir, now: s.now };
  const usage = createAccountUsage({ ...options, provider: () => provider });
  await usage.tick();
  expect(calls).toBe(0);
  await s.db.transaction((q) => setAgentAccountSignInMethodSteps(q, s.id, null));
  provider.signIns = ["one", "two"].map((id) => ({ ...base.signIns[0], id }));
  await usage.tick();
  expect(calls).toBe(0);
  await s.db.transaction((q) => setAgentAccountSignInMethodSteps(q, s.id, "device"));
  provider.signIns = base.signIns;
  await usage.tick();
  expect(calls).toBe(1);
  expect(await raw()).toBe(before);
  expect(await s.db.run((q) => providerUsageSteps(q, s.id))).toBeUndefined();
  provider.signIns = [
    {
      id: "device",
      kind: "token",
      billing: "subscription",
      help: "Paste a token",
      tokenHealth: () => ({ expiresAt: s.now(), health: "expiring" }),
      check: async () => null,
      runnerFiles: () => [],
    },
  ];
  await usage.tick();
  expect(calls).toBe(1);
  const row = await s.db.run((q) => providerUsageSteps(q, s.id));
  expect(JSON.parse(row!.limitsJson!).unavailable).toBe("Sign in again to see usage");
  expect(await raw()).toBe(before);
});

test("device approval encrypts CLI credentials and refreshes once across concurrent ticks", async () => {
  const s = await setup();
  expect(await s.auth.device("workspace", s.id, true)).toMatchObject({
    userCode: "USER-CODE",
    verificationUri: s.fake.issuer + "/codex/device",
  });
  s.advance(5000);
  expect(await s.auth.device("workspace", s.id, false)).toEqual({ state: "pending" });
  s.fake.approve();
  s.advance(5000);
  expect(await s.auth.device("workspace", s.id, false)).toEqual({ state: "signed-in" });
  const stored = await s.db.run((q) => agentCredentialCiphertextSteps(q, s.id));
  expect(stored!.ciphertext).not.toContain("refresh-secret");
  const credential = await s.db.run((q) => readAgentCredentialSteps(q, s.dir, s.id));
  const files = JSON.parse(credential!.blob!);
  expect(JSON.parse(Buffer.from(files[0].data, "base64").toString()).tokens.refresh_token).toBe(
    "refresh-secret-1",
  );
  s.advance(2_999_000);
  await s.auth.tick();
  await s.auth.renew(s.id);
  expect(s.fake.calls.filter((p) => p === "/oauth/token")).toHaveLength(1);
  s.advance(1000);
  await Promise.all([s.auth.tick(), s.auth.tick(), s.auth.renew(s.id), s.auth.renew(s.id)]);
  await s.auth.renew(s.id);
  expect(s.fake.calls.filter((p) => p === "/oauth/token")).toHaveLength(2);
});
test("device sign-in binds the account to every active runner its owner has", async () => {
  const s = await setup();
  await seed(
    s.db,
    (q) =>
      q.orm.insert(q.t.runner).values({
        id: "active",
        workspaceId: "workspace",
        ownerUserId: "user",
        name: "Active",
        status: "active",
        createdAt: s.now(),
      }),
    (q) =>
      q.orm.insert(q.t.runner).values({
        id: "revoked",
        workspaceId: "workspace",
        ownerUserId: "user",
        name: "Revoked",
        status: "active",
        createdAt: s.now(),
        revokedAt: s.now(),
      }),
  );
  await s.auth.device("workspace", s.id, true);
  s.fake.approve();
  s.advance(5000);
  expect(await s.auth.device("workspace", s.id, false)).toEqual({ state: "signed-in" });
  const bindings = await s.db.run((q) =>
    q.all(
      q.orm
        .select({ runnerId: q.t.agentAccountBinding.runnerId })
        .from(q.t.agentAccountBinding)
        .where(eq(q.t.agentAccountBinding.accountId, s.id)),
    ),
  );
  expect(bindings).toEqual([{ runnerId: "active" }]);
});
for (const outcome of ["denied", "expired", "timeout"] as const)
  test(outcome + " stores no credential", async () => {
    const s = await setup();
    await s.auth.device("workspace", s.id, true);
    if (outcome === "denied") s.fake.deny();
    if (outcome === "expired") s.fake.expire();
    s.advance(outcome === "timeout" ? 900_000 : 5000);
    expect(await s.auth.device("workspace", s.id, false)).toEqual({
      state: outcome === "denied" ? "denied" : "expired",
    });
    expect(await s.db.run((q) => agentCredentialCiphertextSteps(q, s.id))).toBeNull();
  });
test("refresh persists rotated tokens from a bound runner and health gates every reader", async () => {
  const s = await setup();
  await seed(
    s.db,
    (q) =>
      q.orm
        .insert(q.t.workspaceUser)
        .values({ id: "user", linearUserId: "user", name: "User", email: "user@example.test" })
        .onConflictDoNothing(),
    (q) =>
      q.orm
        .insert(q.t.workspaceMember)
        .values({
          workspaceId: "workspace",
          userId: "user",
          role: "admin",
          source: "manual",
          active: 1,
          checkedAt: s.now(),
        })
        .onConflictDoNothing(),
    (q) =>
      q.orm.insert(q.t.runner).values({
        id: "runner",
        workspaceId: "workspace",
        ownerUserId: "user",
        name: "Runner",
        status: "active",
        createdAt: s.now(),
      }),
  );
  const holder = { workspaceId: "workspace", accountId: s.id, runnerId: "runner", now: s.now() };
  const binding = await s.db.transaction((q) =>
    bindAgentAccountSteps(q, { userId: "user", ...holder }),
  );
  await s.auth.device("workspace", s.id, true);
  s.fake.approve();
  s.advance(5000);
  await s.auth.device("workspace", s.id, false);
  const uploaded = await s.db.run((q) => readAgentCredentialSteps(q, s.dir, s.id));
  expect(
    await s.db.transaction((q) =>
      writeAgentCredentialSteps(q, s.dir, {
        accountId: s.id,
        runnerId: "runner",
        version: 2,
        blob: uploaded!.blob!,
        now: s.now(),
      }),
    ),
  ).toBe("written");
  s.advance(3_000_000);
  await s.auth.tick();
  const credential = await s.db.run((q) => readAgentCredentialSteps(q, s.dir, s.id));
  expect(credential!.version).toBe(3);
  s.advance(3_000_000);
  s.fake.failRefresh();
  await s.auth.tick();
  expect(await s.db.run((q) => centralAgentAccountsSteps(q, "workspace", "codex"))).toHaveLength(0);
  expect(
    (await s.db.run((q) => bindingAccountHealthSteps(q, binding.id))).some(
      (h) => h.state === "auth_required",
    ),
  ).toBe(true);
  expect(
    (await s.db.run((q) => agentAccountOverviewSteps(q, "workspace", s.now())))[0]!.credential,
  ).toBeNull();
  s.fake.failRefresh(false);
  s.advance(60_000);
  await s.auth.tick();
  expect(await s.db.run((q) => centralAgentAccountsSteps(q, "workspace", "codex"))).toHaveLength(1);
});
test("an outage of the provider keeps the sign-in, and work waits only once its access ends", async () => {
  const s = await setup();
  const runner = {
    id: "runner",
    workspaceId: "workspace",
    ownerUserId: "user",
    name: "Runner",
    status: "active" as const,
    createdAt: s.now(),
  };
  await seed(s.db, (q) => q.orm.insert(q.t.runner).values(runner));
  const holder = { workspaceId: "workspace", accountId: s.id, runnerId: "runner", now: s.now() };
  const binding = await s.db.transaction((q) =>
    bindAgentAccountSteps(q, { userId: "user", ...holder }),
  );
  await s.auth.device("workspace", s.id, true);
  s.fake.approve();
  s.advance(5000);
  await s.auth.device("workspace", s.id, false);
  const signedIn = await storedBlob(s);
  const health = () => s.db.run((q) => bindingAccountHealthSteps(q, binding.id));
  const state = async () => JSON.parse((await s.db.run((q) => readAgentAuthSteps(q, s.id)))!);

  s.fake.failRefresh(503);
  s.advance(3_000_000);
  await s.auth.tick();
  expect(await state()).toMatchObject({ health: "ok", failures: 1, retryAt: s.now() + 60_000 });
  expect(await health()).toEqual([]);

  s.advance(600_000);
  await s.auth.tick();
  const { retryAt } = await state();
  const [waiting, ...others] = await health();
  expect(others).toEqual([]);
  expect(waiting).toMatchObject({ kind: "provider", state: "restricted" });
  expect(waiting!.nextCheckAt).toBeGreaterThan(retryAt);
  expect((await overview(s)).credential).not.toBeNull();
  expect(await s.db.run((q) => centralAgentAccountsSteps(q, "workspace", "codex"))).toHaveLength(1);
  expect(await storedBlob(s)).toMatchObject({ version: 1, blob: signedIn.blob });

  s.advance(25 * 3_600_000);
  await s.auth.tick();
  expect(await health()).toMatchObject([{ kind: "auth", state: "auth_required" }]);
  expect(await storedBlob(s)).toMatchObject({ version: 1, blob: signedIn.blob });

  s.fake.failRefresh(false);
  s.advance((await state()).retryAt - s.now());
  await s.auth.tick();
  expect(await health()).toEqual([]);
  expect(await state()).toMatchObject({ health: "ok", failures: 0, version: 2 });
});
test("a replaced in-flight device poll cannot report sign-in success", async () => {
  const s = await setup();
  const provider = createCodexProvider(s.fake.issuer, s.now);
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const auth = createAgentAuth({
    store: s.db,
    secretsDir: s.dir,
    now: s.now,
    providers: [
      {
        ...provider,
        signIns: [
          {
            ...provider.signIns[0],
            async poll(device) {
              entered.resolve();
              await release.promise;
              return provider.signIns[0].poll(device);
            },
          },
          provider.signIns[1],
        ],
      },
    ],
  });
  await auth.device("workspace", s.id, true);
  s.fake.approve();
  s.advance(5000);
  const poll = auth.device("workspace", s.id, false);
  await entered.promise;
  await auth.device("workspace", s.id, true);
  release.resolve();
  expect(await poll).toEqual({ state: "pending" });
  expect(await s.db.run((q) => agentCredentialCiphertextSteps(q, s.id))).toBeNull();
});

test("provider usage persists per account, polls five minutes, rereads after runs and preserves stale usage", async () => {
  const s = await setup(true);
  let calls = 0;
  let status = 200;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      calls++;
      return Response.json(
        {
          rate_limit: {
            primary_window: {
              used_percent: 100,
              limit_window_seconds: 18000,
              reset_at: 2000000000,
            },
          },
        },
        { status },
      );
    },
  });
  cleanup.push(() => server.stop(true));
  const usage = createAccountUsage({
    store: s.db,
    secretsDir: s.dir,
    now: s.now,
    provider: () => createCodexProvider(undefined, s.now, undefined, server.url.origin),
  });
  await usage.tick();
  const read = () => s.db.run((q) => providerUsageSteps(q, s.id));
  const first = (await read())!;
  expect(JSON.parse(first.limitsJson!).limits).toEqual([
    { window: "5-hour", usedPercent: 100, resetsAt: 2000000000000 },
  ]);
  expect(
    (await s.db.run((q) => centralAgentAccountsSteps(q, "workspace", "codex")))[0]!.limits,
  ).toHaveLength(1);
  s.advance(300000);
  await usage.tick();
  expect(calls).toBe(2);
  expect(JSON.parse((await read())!.limitsJson!).observedAt).toBe(s.now());
  await usage.tick(s.id);
  expect(calls).toBe(3);
  const last = JSON.parse((await read())!.limitsJson!).observedAt;
  s.advance(3600000);
  await usage.tick();
  expect(calls).toBe(3);
  expect(JSON.parse((await read())!.limitsJson!).observedAt).toBe(last);
  expect(JSON.parse((await read())!.limitsJson!).stale).toBe(true);
  s.advance(-3600000);
  status = 401;
  await usage.tick(s.id);
  expect(await s.db.run((q) => centralAgentAccountsSteps(q, "workspace", "codex"))).toHaveLength(0);
  expect(JSON.parse((await read())!.limitsJson!).observedAt).toBe(last);
  expect(JSON.parse((await read())!.limitsJson!).stale).toBe(true);
});
test("poll latency does not skip the next five-minute read and overlapping run completions reread", async () => {
  const s = await setup(true);
  let calls = 0;
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const usage = createAccountUsage({
    store: s.db,
    secretsDir: s.dir,
    now: s.now,
    provider: (name) => ({
      ...ownAgent(name),
      usage: async () => {
        calls++;
        if (calls === 2) {
          entered.resolve();
          await release.promise;
        }
        s.advance(1000);
        return { state: "ok", limits: [{ window: "5-hour", usedPercent: calls, resetsAt: null }] };
      },
    }),
  });
  await usage.tick();
  s.advance(299000);
  const periodic = usage.tick();
  await entered.promise;
  const firstRun = usage.tick(s.id),
    secondRun = usage.tick(s.id);
  release.resolve();
  await Promise.all([periodic, firstRun, secondRun]);
  expect(calls).toBe(4);
  expect(
    JSON.parse((await s.db.run((q) => providerUsageSteps(q, s.id)))!.limitsJson!).limits[0]
      .usedPercent,
  ).toBe(4);
});
test.each(["claude", "codex"] as const)(
  "%s placement after an expired usage credential",
  async (agent) => {
    const s = await setup(agent === "codex", agent);
    const clock = new FakeClock(s.now());
    const token = await claudeTokenMethod(s.now).check("sk-ant-oat01-fake");
    const saveToken = (version: number) =>
      s.db.transaction((q) =>
        writeAgentCredentialSteps(q, s.dir, {
          accountId: s.id,
          runnerId: null,
          version,
          now: clock.now(),
          replaced: true,
          blob: JSON.stringify(token!.files),
        }),
      );
    if (agent === "claude") await saveToken(1);
    const start = s.now();
    await seed(s.db, (q) =>
      q.orm.insert(q.t.runner).values({
        id: "runner",
        workspaceId: "workspace",
        ownerUserId: "user",
        name: "Runner",
        status: "active",
        createdAt: start,
        lastSeenAt: start + 600_000,
      }),
    );
    const binding = await s.db.transaction((q) =>
      bindAgentAccountSteps(q, {
        userId: "user",
        workspaceId: "workspace",
        accountId: s.id,
        runnerId: "runner",
        now: start,
      }),
    );
    const ready = () =>
      s.db.run((q) =>
        bindingReadinessSteps(q, {
          bindingId: binding.id,
          now: clock.now(),
          runnerCapacity: false,
        }),
      );
    expect(await ready()).toMatchObject({ ready: true });
    await createAccountUsage({
      store: s.db,
      secretsDir: s.dir,
      now: () => clock.now(),
      provider: (name) => ({
        ...ownAgent(name),
        usage: async () => ({
          state: "sign-in-refused",
          retryAfterMs: agent === "codex" ? 300_000 : null,
        }),
      }),
    }).tick(s.id);
    const retryAt = agent === "codex" ? start + 300_000 : undefined;
    expect(JSON.parse((await s.db.run((q) => readAgentAuthSteps(q, s.id)))!).retryAt).toBe(retryAt);
    expect(await ready()).toEqual({
      ready: false,
      reason: "auth-required",
      until: retryAt ?? null,
    });
    clock.advance(600_000);
    if (agent === "codex") {
      expect(await ready()).toMatchObject({ ready: true });
    } else {
      expect(await ready()).toEqual({ ready: false, reason: "auth-required", until: null });
      await saveToken(2);
      expect(await ready()).toMatchObject({ ready: true });
    }
  },
);
for (const refused of [true, false])
  test(`replaced credential ignores an in-flight ${refused ? "refusal" : "failure"}`, async () => {
    const s = await setup(true);
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    let fail = false;
    const usage = createAccountUsage({
      store: s.db,
      secretsDir: s.dir,
      now: s.now,
      provider: (name) => ({
        ...ownAgent(name),
        usage: async () => {
          if (fail) {
            entered.resolve();
            await release.promise;
            if (refused) return { state: "sign-in-refused", retryAfterMs: null };
            throw new Error("provider unavailable");
          }
          return { state: "ok", limits: [] };
        },
      }),
    });
    await usage.tick();
    fail = true;
    const pending = usage.tick(s.id);
    await entered.promise;
    const credential = (await s.db.run((q) => readAgentCredentialSteps(q, s.dir, s.id)))!;
    await s.db.transaction((q) =>
      writeAgentCredentialSteps(q, s.dir, {
        accountId: s.id,
        runnerId: null,
        version: 2,
        blob: credential.blob!,
        now: s.now(),
      }),
    );
    const state = JSON.stringify({
      state: "signed-in",
      version: 2,
      health: "ok",
      retryAt: 0,
      failures: 0,
    });
    await s.db.transaction((q) => writeAgentAuthSteps(q, s.id, state));
    release.resolve();
    await pending;
    expect(await s.db.run((q) => readAgentAuthSteps(q, s.id))).toBe(state);
    expect(
      JSON.parse((await s.db.run((q) => providerUsageSteps(q, s.id)))!.limitsJson!).stale,
    ).toBe(false);
  });
test("every scheduled poll reads later accounts despite changing latency", async () => {
  const s = await setup(true);
  const other = await s.db.transaction((q) =>
    createAgentAccountSteps(q, {
      ownerUserId: "user",
      workspaceId: "workspace",
      agent: "codex",
      label: "Second",
      now: s.now(),
    }),
  );
  const credential = (await s.db.run((q) => readAgentCredentialSteps(q, s.dir, s.id)))!;
  await s.db.transaction((q) =>
    writeAgentCredentialSteps(q, s.dir, {
      accountId: other.id,
      runnerId: null,
      version: 1,
      blob: credential.blob!,
      now: s.now(),
    }),
  );
  let calls = 0;
  const usage = createAccountUsage({
    store: s.db,
    secretsDir: s.dir,
    now: s.now,
    provider: (name) => ({
      ...ownAgent(name),
      usage: async () => {
        if (++calls === 1) s.advance(1000);
        return { state: "ok", limits: [] };
      },
    }),
  });
  await usage.tick();
  expect(calls).toBe(2);
  s.advance(299000);
  await usage.tick();
  expect(calls).toBe(4);
});
test("a refused read stores the reason and the poll still reads the other account", async () => {
  const s = await setup(true);
  const other = await s.db.transaction((q) =>
    createAgentAccountSteps(q, {
      ownerUserId: "user",
      workspaceId: "workspace",
      agent: "codex",
      label: "Second",
      now: s.now(),
    }),
  );
  const credential = (await s.db.run((q) => readAgentCredentialSteps(q, s.dir, s.id)))!;
  await s.db.transaction((q) =>
    writeAgentCredentialSteps(q, s.dir, {
      accountId: other.id,
      runnerId: null,
      version: 1,
      blob: credential.blob!,
      now: s.now(),
    }),
  );
  let calls = 0;
  let refuse = true;
  const usage = createAccountUsage({
    store: s.db,
    secretsDir: s.dir,
    now: s.now,
    provider: (name) => ({
      ...ownAgent(name),
      usage: async () => {
        if (++calls === 1 && refuse)
          return {
            state: "unavailable",
            code: "vendor-error",
            message: "Usage unavailable (HTTP 429)",
          };
        return { state: "ok", limits: [{ window: "5-hour", usedPercent: 10, resetsAt: null }] };
      },
    }),
  });
  await usage.tick();
  expect(calls).toBe(2);
  const stored = async () =>
    (
      await Promise.all([s.id, other.id].map((id) => s.db.run((q) => providerUsageSteps(q, id))))
    ).map((row) => JSON.parse(row!.limitsJson!));
  const [refused, read] = (await stored()).sort((a, b) => a.limits.length - b.limits.length);
  expect(refused).toEqual({
    limits: [],
    observedAt: s.now(),
    stale: true,
    unavailable: "Usage unavailable (HTTP 429)",
  });
  expect(read.limits).toEqual([{ window: "5-hour", usedPercent: 10, resetsAt: null }]);
  expect(read.unavailable).toBeUndefined();
  refuse = false;
  calls = 0;
  await usage.tick();
  for (const reading of await stored()) {
    expect(reading.limits).toHaveLength(1);
    expect(reading.unavailable).toBeUndefined();
  }
});
test("a read that fails without an HTTP status still stores that usage is unavailable", async () => {
  const s = await setup(true);
  const usage = createAccountUsage({
    store: s.db,
    secretsDir: s.dir,
    now: s.now,
    provider: (name) => ({
      ...ownAgent(name),
      usage: async () => {
        throw new Error("The operation timed out.");
      },
    }),
  });
  await usage.tick();
  expect(
    JSON.parse((await s.db.run((q) => providerUsageSteps(q, s.id)))!.limitsJson!).unavailable,
  ).toBe("Usage unavailable");
});
test("an expired token leaves the account ready while a refused sign-in stops it", async () => {
  const s = await setup(true);
  const poll = (result: AgentUsageResult) =>
    createAccountUsage({
      store: s.db,
      secretsDir: s.dir,
      now: s.now,
      provider: (name) => ({ ...ownAgent(name), usage: async () => result }),
    }).tick();
  const usable = async () =>
    (await s.db.run((q) => centralAgentAccountsSteps(q, "workspace", "codex"))).length;
  await poll({
    state: "unavailable",
    code: "token-expired",
    message: "Sign in again to see usage",
  });
  expect(await usable()).toBe(1);
  await poll({ state: "sign-in-refused", retryAfterMs: null });
  expect(await usable()).toBe(0);
});
test("a usage reader that hangs, sends bad data or is missing marks only the reading", async () => {
  const s = await setup(true);
  const reason = async (provider: Pick<AgentProvider, "usage">) => {
    await createAccountUsage({
      store: s.db,
      secretsDir: s.dir,
      now: s.now,
      provider: (name) => ({ ...ownAgent(name), usage: undefined, ...provider }),
      readTimeoutMs: 1,
    }).tick();
    const row = await s.db.run((q) => providerUsageSteps(q, s.id));
    return JSON.parse(row!.limitsJson!).unavailable as string;
  };
  expect(await reason({ usage: () => new Promise(() => {}) })).toBe("Usage unavailable");
  expect(
    await reason({
      usage: async () => ({
        state: "ok",
        limits: [{ window: "", usedPercent: Number.NaN, resetsAt: null }],
      }),
    }),
  ).toBe("Usage unavailable");
  expect(await reason({})).toBe("This agent does not report usage");
  expect(await s.db.run((q) => centralAgentAccountsSteps(q, "workspace", "codex"))).toHaveLength(1);
});
const pendingGrant = async (s: Awaited<ReturnType<typeof setup>>) => ({
  setting: await s.db.run((q) => readAgentAuthSteps(q, "device:" + s.id)),
  secret: readSecretFile(join(s.dir, "agent-auth-device-" + s.id), false),
});
test("a pending device grant keeps its device code in the secret store until sign-in completes", async () => {
  const s = await setup();
  for (const _ of [1, 2]) {
    const started = await s.auth.device("workspace", s.id, true);
    expect(JSON.stringify(started)).not.toContain("device-secret");
    s.advance(5000);
    expect(await s.auth.device("workspace", s.id, false)).toEqual({ state: "pending" });
    const grant = await pendingGrant(s);
    expect(grant.setting).not.toContain("device-secret");
    expect(grant.setting).not.toContain("deviceId");
    expect(grant.secret).toBe("device-secret");
  }
  s.fake.approve();
  s.advance(5000);
  expect(await s.auth.device("workspace", s.id, false)).toEqual({ state: "signed-in" });
  expect((await pendingGrant(s)).secret).toBeNull();
});
test("an expired device grant is swept from the secret store", async () => {
  const s = await setup();
  await s.auth.device("workspace", s.id, true);
  s.advance(900_000);
  await s.auth.tick();
  const grant = await pendingGrant(s);
  expect(grant.secret).toBeNull();
  expect(grant.setting).not.toContain("deviceId");
  expect(await s.auth.device("workspace", s.id, false)).toEqual({ state: "expired" });
});
test("a stored grant with its device code in settings is moved to the secret store", async () => {
  const s = await setup();
  const device = {
    userCode: "USER-CODE",
    verificationUri: "https://example.invalid/device",
    interval: 5,
    expiresAt: s.now() + 600_000,
    deviceId: "legacy-device-marker",
  };
  const state = { state: "pending", device, nextPoll: s.now(), failures: 0, retryAt: 0 };
  await s.db.transaction((q) => writeAgentAuthSteps(q, "device:" + s.id, JSON.stringify(state)));
  await s.auth.tick();
  const grant = await pendingGrant(s);
  expect(grant.secret).toBe("legacy-device-marker");
  expect(grant.setting).not.toContain("legacy-device-marker");
  expect(await s.auth.device("workspace", s.id, false)).toEqual({ state: "pending" });
  expect(s.fake.calls.at(-1)).toContain("/deviceauth/token");
});

test("backfill records old member and workspace methods once without replacing credentials", async () => {
  const s = await setup(true);
  const cases = [
    ["workspace-key", "claude", ".paws/api-key.json", "api-key", null],
    ["oauth", "claude", ".claude/.credentials.json", null, "user"],
    ["settings", "claude", ".claude/.claude.json", null, "user"],
    ["setup", "claude", ".claude/paws-oauth.json", "setup-token", "user"],
    ["plan", "opencode", ".paws/opencode-google-ai-plan.json", "google-ai-plan", "user"],
    ["device", "opencode", ".paws/opencode-credential.json", "device", "user"],
    ["unknown", "codex", "unknown.json", null, "user"],
  ] as const;
  for (const [id, agent, path, , ownerUserId] of cases) {
    await seed(s.db, (q) =>
      q.orm.insert(q.t.agentAccount).values({
        id,
        agent,
        ownerUserId,
        workspaceId: "workspace",
        label: id,
        createdAt: s.now(),
        updatedAt: s.now(),
      }),
    );
    await s.db.transaction((q) =>
      writeAgentCredentialSteps(q, s.dir, {
        accountId: id,
        runnerId: null,
        version: 1,
        blob: JSON.stringify([{ path, data: "e30=" }]),
        now: s.now(),
      }),
    );
  }
  const ids = [s.id, ...cases.map(([id]) => id)];
  const saved = () =>
    Promise.all(ids.map((id) => s.db.run((q) => agentCredentialCiphertextSteps(q, id))));
  const method = (id: string) => s.db.run((q) => agentAccountSignInMethodSteps(q, id));
  const before = await saved();
  for (const id of ids)
    await s.db.transaction((q) => setAgentAccountSignInMethodSteps(q, id, null));
  const usage = createAccountUsage({
    store: s.db,
    secretsDir: s.dir,
    provider: (name) => ({
      ...ownAgent(name),
      usage: async () => ({ state: "ok", limits: [] }),
    }),
  });
  await usage.tick("device");
  expect(await s.db.run((q) => providerUsageSteps(q, "device"))).toMatchObject({ state: "ok" });
  expect(await method("device")).toBeNull();
  const auth = createAgentAuth({ store: s.db, secretsDir: s.dir, providers: ownAgents() });
  await auth.backfillMethods();
  expect(await method(s.id)).toBe("device");
  for (const [id, , , expected] of cases) expect(await method(id)).toBe(expected);
  await s.db.transaction((q) => setAgentAccountSignInMethodSteps(q, s.id, "new-method"));
  await auth.backfillMethods();
  expect(await method(s.id)).toBe("new-method");
  expect(await saved()).toEqual(before);
  expect(await s.auth.refresh(s.id)).toBe(false);
  const accounts = await s.db.run((q) =>
    agentAccountOverviewSteps(q, "workspace", s.now(), "user"),
  );
  expect(accounts.some((a) => a.id === "workspace-key")).toBe(false);
  expect(accounts.find((a) => a.id === s.id)?.credential).toBeTruthy();
});

test("a missing provider leaves a signed-in account intact until it returns", async () => {
  const s = await setup(true);
  const auth = createAgentAuth({ store: s.db, secretsDir: s.dir, providers: [], now: s.now });
  const raw = () => s.db.run((q) => readAgentAuthSteps(q, s.id));
  const before = await raw();
  s.advance(3_000_000);
  await auth.tick();
  expect(await auth.refresh(s.id)).toBe(false);
  expect(await raw()).toBe(before);
  expect(await s.auth.refresh(s.id)).toBe(true);
});

async function pausedRefresh() {
  const s = await setup(true);
  const base = createCodexProvider(s.fake.issuer, s.now);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const [device, key] = base.signIns;
  const delayed: typeof device = {
    ...device,
    async refresh(c) {
      entered.resolve();
      await release.promise;
      return device.refresh(c);
    },
  };
  const auth = createAgentAuth({
    store: s.db,
    secretsDir: s.dir,
    now: s.now,
    providers: [{ ...base, signIns: [delayed, key] }],
  });
  const refreshed = auth.refresh(s.id);
  await entered.promise;
  return { s, release, refreshed };
}
test("a usage refusal cannot discard a rotating credential", async () => {
  const { s, release, refreshed } = await pausedRefresh();
  await createAccountUsage({
    store: s.db,
    secretsDir: s.dir,
    now: s.now,
    provider: (name) => ({
      ...ownAgent(name),
      usage: async () => ({ state: "sign-in-refused", retryAfterMs: null }),
    }),
  }).tick();
  release.resolve();
  expect(await refreshed).toBe(true);
  expect(await s.auth.refresh(s.id)).toBe(true);
});
test("a late device refresh cannot expire a replacement API key", async () => {
  const { s, release, refreshed } = await pausedRefresh();
  await s.db.transaction((q) =>
    writeAgentCredentialSteps(q, s.dir, {
      accountId: s.id,
      runnerId: null,
      version: 2,
      now: s.now(),
      blob: JSON.stringify([{ path: ".paws/api-key.json", data: "e30=" }]),
      signInMethod: "api-key",
      auth: "api_key",
      replaced: true,
    }),
  );
  release.resolve();
  expect(await refreshed).toBe(false);
  expect(await s.db.run((q) => agentAccountSignInMethodSteps(q, s.id))).toBe("api-key");
  expect(
    (await s.db.run((q) => agentAccountOverviewSteps(q, "workspace", s.now())))[0]!.credential,
  ).not.toBeNull();
});

async function storeSignIn(
  s: Awaited<ReturnType<typeof setup>>,
  path: string,
  value: object,
  version = 1,
) {
  const data = Buffer.from(JSON.stringify(value)).toString("base64");
  const blob = JSON.stringify([{ path, data }]);
  const written = await s.db.transaction((q) =>
    writeAgentCredentialSteps(q, s.dir, {
      accountId: s.id,
      runnerId: null,
      version,
      now: s.now(),
      blob,
    }),
  );
  expect(written).toBe("written");
  return blob;
}
const storedBlob = async (s: Awaited<ReturnType<typeof setup>>) =>
  (await s.db.run((q) => readAgentCredentialSteps(q, s.dir, s.id)))!;
const overview = async (s: Awaited<ReturnType<typeof setup>>) =>
  (await s.db.run((q) => agentAccountOverviewSteps(q, "workspace", s.now())))[0]!;

test("Paws renews a Codex sign-in that a runner used to renew", async () => {
  const s = await setup();
  const claims = Buffer.from(JSON.stringify({ exp: s.now() / 1000 + 3600 })).toString("base64url");
  const tokens = {
    access_token: `e30.${claims}.x`,
    id_token: "e30.e30.x",
    refresh_token: "refresh-secret",
  };
  const before = await storeSignIn(s, ".codex/auth.json", { auth_mode: "chatgpt", tokens });
  await s.auth.tick();
  expect(JSON.parse((await s.db.run((q) => readAgentAuthSteps(q, s.id)))!)).toMatchObject({
    state: "signed-in",
    health: "ok",
    version: 1,
    expiresAt: s.now() + 3_600_000,
  });
  expect(await storedBlob(s)).toMatchObject({ version: 1, blob: before });
  s.advance(3_000_000);
  await s.auth.tick();
  const renewed = await storedBlob(s);
  expect(renewed.version).toBe(2);
  expect(renewed.blob).not.toBe(before);
});

test("an ended Claude browser sign-in needs a new one, and Paws keeps what is stored", async () => {
  const s = await setup(false, "claude");
  const claudeAiOauth = {
    accessToken: "access",
    refreshToken: "renewal",
    expiresAt: s.now() + 3_600_000,
  };
  const before = await storeSignIn(s, ".claude/.credentials.json", { claudeAiOauth });
  await s.auth.tick();
  expect(await s.db.run((q) => readAgentAuthSteps(q, s.id))).toBeNull();
  expect((await overview(s)).credential).toBeTruthy();
  s.advance(3_600_000);
  await s.auth.tick();
  await s.auth.tick();
  expect((await overview(s)).credential).toBeNull();
  expect(await storedBlob(s)).toMatchObject({ version: 1, blob: before });
  expect(s.fake.calls).toEqual([]);

  const token = await claudeTokenMethod(s.now).check("sk-ant-oat01-fake");
  await s.db.transaction((q) =>
    writeAgentCredentialSteps(q, s.dir, {
      accountId: s.id,
      runnerId: null,
      version: 2,
      now: s.now(),
      replaced: true,
      blob: JSON.stringify(token!.files),
    }),
  );
  await s.auth.tick();
  expect((await overview(s)).credential).toBeTruthy();
});
