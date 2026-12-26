import { afterEach, expect, test } from "bun:test";
import { createSignInPolicy } from "../src/agent-auth";
import { createClaudeProvider, createFakeAgentProvider, agentSignIn } from "../src/plugins";
import { eq } from "drizzle-orm";
import { JOB_KIND, USAGE_LIMIT_RETRY_MS } from "../src/core";
import {
  ACCOUNT_RESET_SLACK_MS,
  accountAttemptsInFlightSteps,
  bindingAccountHealthSteps,
  enqueueJob,
  listJobs,
  postgresDb,
  writeAgentAuthSteps,
  putAgentCredentialSecretSteps,
  recordAccountObservationSteps,
  readSettingSteps,
  resumeAccountCredentialSteps,
  resumeAccountHealthNowSteps,
  saveProviderUsageSteps,
  staleProviderUsageSteps,
  type AccountObservation,
  type Db,
} from "../src/db";
import { describePglite, seed, withoutForeignKeys, type PgliteTestDb } from "./pglite-fixtures";
import { seedRunner } from "./runner-rows";

const NOW = 1_800_000_000_000;
const open: PgliteTestDb[] = [];
afterEach(async () => {
  for (const handle of open.splice(0)) await handle.close();
});

async function accounts(db: Db) {
  await withoutForeignKeys(db);
  await seedRunner(db, "R1");
  await seedRunner(db, "R2");
  await seed(
    db,
    (q) =>
      q.orm.insert(q.t.agentAccount).values({
        id: "A",
        workspaceId: "acme",
        agent: "claude",
        label: "A",
        createdAt: NOW,
        updatedAt: NOW,
      }),
    (q) =>
      q.orm.insert(q.t.agentAccountBinding).values(
        ["R1", "R2"].map((runnerId) => ({
          id: `A-${runnerId}`,
          workspaceId: "acme",
          accountId: "A",
          agent: "claude",
          runnerId,
          quotaScope: "account",
          createdAt: NOW,
        })),
      ),
  );
}

const observe = (db: Db, observation: AccountObservation) =>
  db.transaction((q) => recordAccountObservationSteps(q, observation));

test("the token method reports the renewal window without inspecting a CLI login", async () => {
  const method = agentSignIn(
    createClaudeProvider(
      () => NOW,
      async () => true,
    ),
    "subscription",
  );
  if (method.kind !== "token") throw new Error("Expected a token method");
  const credential = (await method.check("sk-ant-oat01-fake"))!;
  const warning = credential.expiresAt - 14 * 86_400_000;
  expect(method.tokenHealth!(credential, warning - 1)?.health).toBe("healthy");
  expect(method.tokenHealth!(credential, warning)).toEqual({
    health: "expiring",
    expiresAt: credential.expiresAt,
  });
  expect(
    method.tokenHealth!(
      { files: [{ path: ".claude/.credentials.json", data: "e30=" }], expiresAt: 0 },
      NOW,
    ),
  ).toBeNull();
});

test("an installed policy chooses the stored method and fails closed on missing methods", () => {
  let on = true;
  const provider = createFakeAgentProvider();
  const policy = createSignInPolicy(() => (on ? provider : undefined));
  expect(policy("sample-agent", "plan", "subscription")?.renewable).toBe(false);
  expect(policy("sample-agent", "unknown", "subscription")).toBeUndefined();
  expect(policy("sample-agent", "plan", "api_key")).toBeUndefined();
  on = false;
  expect(policy("sample-agent", "plan", "subscription")).toBeUndefined();
  expect(policy("codex", null, "subscription")?.renewable).toBe(true);
  expect(policy("opencode", "google-ai-plan", "subscription")?.quotaRecheckMs).toBe(86_400_000);
});

describePglite((connect) => {
  test("a replacement invalidates snapshots on older workers", async () => {
    const handle = await connect();
    open.push(handle);
    const { db } = handle;
    await accounts(db);
    await db.transaction((q) => resumeAccountCredentialSteps(q, "A", NOW));
    expect(await db.run((q) => readSettingSteps(q, "opencode-sign-in:A"))).toBe(String(NOW));
  });
  test("a saved token refuses a retry date left by an older refresh", async () => {
    const handle = await connect();
    open.push(handle);
    const db = postgresDb(
      handle.db.orm,
      undefined,
      createSignInPolicy(() => undefined),
    );
    await accounts(db);
    await db.transaction(function* (q) {
      yield* q.exec(
        q.orm.insert(q.t.agentAccountCredential).values({
          accountId: "A",
          agent: "claude",
          version: 1,
          ciphertext: "",
          updatedAt: NOW,
        }),
      );
      yield* putAgentCredentialSecretSteps(q, "A", "sealed", NOW);
      yield* writeAgentAuthSteps(
        q,
        "A",
        JSON.stringify({ version: 1, health: "auth-expired", failures: 1, retryAt: NOW + 100 }),
      );
    });
    const [failure] = await db.run((q) => bindingAccountHealthSteps(q, "A-R1"));
    expect(failure).toMatchObject({ state: "auth_required", nextCheckAt: null });
  });
  test("an observation applies once, a stale one is refused, and a removed binding is not cleared", async () => {
    const handle = await connect();
    open.push(handle);
    const { db } = handle;
    await accounts(db);
    const exhausted = {
      bindingId: "A-R1",
      source: "result",
      observedAt: NOW,
      now: NOW,
      state: "exhausted",
      resetsAt: NOW + 1000,
    } as const;

    expect(await observe(db, { ...exhausted, sourceId: "s1" })).toEqual({ quota: "applied" });
    expect(await observe(db, { ...exhausted, sourceId: "s1" })).toEqual({ quota: "duplicate" });
    const ok = { ...exhausted, state: "ok", clears: ["quota"] } as const;
    expect(await observe(db, { ...ok, sourceId: "s2" })).toEqual({ quota: "stale" });
    expect(await db.run((q) => bindingAccountHealthSteps(q, "A-R2"))).toEqual([
      {
        limitsJson: null,
        kind: "quota",
        scope: "account",
        scopeId: "A",
        model: "",
        workspaceId: "acme",
        agent: "claude",
        state: "exhausted",
        source: "result",
        sourceId: "s1",
        bindingId: "A-R1",
        runnerId: "R1",
        observedAt: NOW,
        resetsAt: NOW + 1000,
        nextCheckAt: NOW + 1000 + ACCOUNT_RESET_SLACK_MS,
        failures: 1,
        updatedAt: NOW,
      },
    ]);

    await db.run((q) => resumeAccountHealthNowSteps(q, "claude", "R2", NOW + 5));
    expect((await db.run((q) => bindingAccountHealthSteps(q, "A-R1")))[0]?.nextCheckAt).toBe(
      NOW + 1000 + ACCOUNT_RESET_SLACK_MS,
    );
    await db.run((q) => resumeAccountHealthNowSteps(q, "claude", null, NOW + 5));
    expect((await db.run((q) => bindingAccountHealthSteps(q, "A-R1")))[0]?.nextCheckAt).toBe(
      NOW + 5,
    );

    await db.run(function* (q) {
      yield* q.exec(
        q.orm.update(q.t.agentAccount).set({ enabled: 0 }).where(eq(q.t.agentAccount.id, "A")),
      );
    });
    expect(
      await observe(db, { ...ok, sourceId: "s3", observedAt: NOW + 10, now: NOW + 10 }),
    ).toEqual({ quota: "removed" });
    expect(await db.run((q) => bindingAccountHealthSteps(q, "missing"))).toEqual([]);
  });

  test("a quota that leaves exhausted wakes the jobs deferred on that agent's usage limit", async () => {
    const handle = await connect();
    open.push(handle);
    const { db } = handle;
    await accounts(db);
    const deferred = (itemId: string, usageLimitAgent: string) =>
      enqueueJob(db, {
        queue: JOB_KIND.resume,
        runAt: NOW + USAGE_LIMIT_RETRY_MS,
        payload: { itemId, usageLimitAgent },
        now: NOW,
      });
    const claude = await deferred("I1", "claude");
    const codex = await deferred("I2", "codex");
    const runAt = async (id: number) => (await listJobs(db)).find((job) => job.id === id)?.runAt;
    const base = { bindingId: "A-R1", source: "login_check" } as const;
    await observe(db, {
      ...base,
      sourceId: "e1",
      observedAt: NOW,
      now: NOW,
      state: "exhausted",
      resetsAt: NOW + 3 * 24 * 60 * 60_000,
    });
    expect(await runAt(claude)).toBe(NOW + USAGE_LIMIT_RETRY_MS);
    await observe(db, {
      ...base,
      sourceId: "o1",
      observedAt: NOW + 60_000,
      now: NOW + 60_000,
      state: "ok",
      clears: ["quota"],
    });
    expect(await runAt(claude)).toBe(NOW + 60_000);
    expect(await runAt(codex)).toBe(NOW + USAGE_LIMIT_RETRY_MS);
  });

  test("new provider quota wakes waits while stale readings leave result exhaustion unchanged", async () => {
    const handle = await connect();
    open.push(handle);
    const { db } = handle;
    await accounts(db);
    await observe(db, {
      bindingId: "A-R1",
      source: "result",
      sourceId: "run",
      observedAt: NOW,
      now: NOW,
      state: "exhausted",
      resetsAt: NOW + 1000,
    });
    const job = await enqueueJob(db, {
      queue: JOB_KIND.resume,
      runAt: NOW + USAGE_LIMIT_RETRY_MS,
      payload: { itemId: "I1", usageLimitAgent: "claude" },
      now: NOW,
    });
    const health = () => db.run((q) => bindingAccountHealthSteps(q, "A-R1"));
    const original = await health();
    const account = { id: "A", workspaceId: "acme", agent: "claude" };
    await db.transaction((q) => staleProviderUsageSteps(q, account, "unavailable", NOW + 1));
    const stale = (await health())[0]!;
    expect({ ...stale, limitsJson: undefined }).toEqual({ ...original[0]!, limitsJson: undefined });
    expect(JSON.parse(stale.limitsJson!)).toMatchObject({
      stale: true,
      unavailable: "unavailable",
    });
    expect((await listJobs(db)).find((j) => j.id === job)?.runAt).toBe(NOW + USAGE_LIMIT_RETRY_MS);
    original[0] = stale;
    const limits = [{ window: "Weekly", usedPercent: 0, resetsAt: null }];
    await db.transaction((q) => saveProviderUsageSteps(q, account, limits, NOW - 1));
    expect(await health()).toEqual(original);
    expect((await listJobs(db)).find((j) => j.id === job)?.runAt).toBe(NOW + USAGE_LIMIT_RETRY_MS);
    await db.transaction((q) => saveProviderUsageSteps(q, account, limits, NOW + 1));
    expect((await health())[0]).toMatchObject({
      state: "ok",
      resetsAt: null,
      nextCheckAt: NOW + 1,
      source: "login_check",
      sourceId: "provider-usage",
      observedAt: NOW + 1,
      updatedAt: NOW + 1,
    });
    expect((await listJobs(db)).find((j) => j.id === job)?.runAt).toBe(NOW + 1);
    const spent = [{ window: "Weekly", usedPercent: 100, resetsAt: NOW + 2000 }];
    await db.transaction((q) => saveProviderUsageSteps(q, account, spent, NOW + 2));
    expect((await health())[0]).toMatchObject({
      state: "exhausted",
      resetsAt: NOW + 2000,
      nextCheckAt: NOW + 2000 + ACCOUNT_RESET_SLACK_MS,
      observedAt: NOW + 2,
    });
  });

  test("attempts in flight count open usage on the account or binding", async () => {
    const handle = await connect();
    open.push(handle);
    const { db } = handle;
    await accounts(db);
    const command = (commandId: string, bindingId: string) =>
      seed(db, (q) =>
        q.orm.insert(q.t.runnerCommandAccount).values({
          commandId,
          workspaceId: "acme",
          runnerId: bindingId.slice(2),
          agent: "claude",
          accountId: "A",
          bindingId,
          named: 1,
          recordedAt: NOW,
        }),
      );
    const usage = (commandId: string, startedAt: number, endedAt: number | null = null) =>
      seed(db, (q) =>
        q.orm.insert(q.t.runnerExecutionUsage).values({
          commandId,
          runnerId: "R1",
          ownerUserId: "owner",
          role: "implementer",
          purpose: "work",
          startedAt,
          endedAt,
        }),
      );
    await command("u1", "A-R1");
    await usage("u1", NOW);
    await command("u2", "A-R1");
    await usage("u2", NOW, NOW + 1);
    await command("u3", "A-R1");
    await usage("u3", NOW - 1);
    await command("d1", "A-R2");
    await usage("d1", NOW);

    const count = (bindingId: string, scope: "account" | "binding") =>
      db.run((q) => accountAttemptsInFlightSteps(q, bindingId, NOW, scope));
    expect(await count("A-R1", "account")).toBe(2);
    expect(await count("A-R1", "binding")).toBe(1);
    expect(await count("A-R2", "binding")).toBe(1);
    expect(await count("missing", "account")).toBe(0);
  });
});
