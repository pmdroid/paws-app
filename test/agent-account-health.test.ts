import { openStoreWithAgents } from "./agent-facts";
import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ACCOUNT_RECHECK_BASE_MS,
  ACCOUNT_RECHECK_MAX_MS,
  ACCOUNT_RESET_SLACK_MS,
  accountRecheckDelay,
  bindAgentAccount,
  bindingAccountHealth,
  createAgentAccount,
  insertQueuedItem,
  holdForRunnerSetup,
  listJobs,
  recordAccountObservation,
  recordCommandAccount,
  recordRunnerAccountCapability,
  runnerAccountUnsupportedSteps,
  removeAgentBinding,
  resumeAccountHealthNow,
  resumeAccountHealthNowSteps,
  setAgentAccountEnabled,
  type Db,
  type Q,
} from "../src/db";
import {
  bindingReadinessSteps,
  classifyAgentFailure,
  eligibleRunnersSteps,
  createRunnerPlacement,
} from "../src/runner-placement";
import { RUNNER_MEMORY_ACCOUNT_PROTOCOL, type RunnerResult } from "../src/runner-protocol";
import { writeAgentCredentialSteps } from "../src/credentials";
import { copyMigratedPglite, tempStore } from "./pglite";
import { currentRunnerHost, sealedCredentialSecret, seed as insert } from "./pglite-fixtures";
import type { RunnerStatus } from "../src/core";

const NOW = 1_800_000_000_000;
const bindingReadiness = (db: Db, input: Parameters<typeof bindingReadinessSteps>[1]) =>
  db.run((q) => bindingReadinessSteps(q, input));
const write = (db: Db, query: (q: Q) => PromiseLike<unknown>) => db.run((q) => q.exec(query(q)));
const closers: (() => Promise<void>)[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const limitAccount = (db: Db, id: string, concurrency: number) =>
  insert(db, (q) =>
    q.orm.update(q.t.agentAccount).set({ concurrency }).where(eq(q.t.agentAccount.id, id)),
  );

async function seed(db: Db) {
  await write(db, (q) =>
    q.orm.insert(q.t.workspace).values({
      id: "W1",
      linearOrganizationId: "org-W1",
      name: "W1",
      createdAt: NOW,
    }),
  );
  await write(db, (q) =>
    q.orm.insert(q.t.workspaceUser).values({
      id: "U1",
      linearUserId: "linear-U1",
      name: "Owner",
      email: "owner@example.test",
    }),
  );
  await write(db, (q) =>
    q.orm.insert(q.t.workspaceMember).values({
      workspaceId: "W1",
      userId: "U1",
      role: "admin",
      source: "manual",
      active: 1,
      checkedAt: NOW,
    }),
  );
  await write(db, (q) =>
    q.orm.insert(q.t.runner).values(
      ["R1", "R2", "R3"].map((id) => ({
        id,
        workspaceId: "W1",
        ownerUserId: "U1",
        name: id,
        status: "active" as const,
        createdAt: NOW,
        lastSeenAt: NOW,
      })),
    ),
  );
  const a = await createAgentAccount(db, {
    ownerUserId: "U1",
    workspaceId: "W1",
    agent: "claude",
    now: NOW,
  });
  const b = await createAgentAccount(db, {
    ownerUserId: "U1",
    workspaceId: "W1",
    agent: "claude",
    now: NOW,
  });
  const c = await createAgentAccount(db, {
    ownerUserId: "U1",
    workspaceId: "W1",
    agent: "codex",
    now: NOW,
  });
  for (const account of [a, b, c])
    await write(db, (q) =>
      q.orm.insert(q.t.agentAccountCredential).values({
        accountId: account.id,
        agent: account.agent,
        ciphertext: "",
        version: 1,
        updatedAt: NOW,
      }),
    ).then(() => write(db, sealedCredentialSecret(account.id, NOW)));
  const bind = async (accountId: string, runnerId: string) =>
    (await bindAgentAccount(db, { userId: "U1", workspaceId: "W1", accountId, runnerId, now: NOW }))
      .id;
  return {
    accounts: { a: a.id, b: b.id, c: c.id },
    bindings: {
      a1: await bind(a.id, "R1"),
      a2: await bind(a.id, "R2"),
      b1: await bind(b.id, "R1"),
      c2: await bind(c.id, "R2"),
    },
  };
}

async function fixture() {
  const { db, close } = await tempStore();
  closers.push(close);
  return { db, ...(await seed(db)) };
}

const setRunner = (
  db: Db,
  values: { lastSeenAt?: number; status?: RunnerStatus; revokedAt?: number },
  id?: string,
) =>
  write(db, (q) => {
    const update = q.orm.update(q.t.runner).set(values);
    return id === undefined ? update : update.where(eq(q.t.runner.id, id));
  });

const seen = (db: Db, at: number) => setRunner(db, { lastSeenAt: at });

async function issueVm(db: Db, runnerId: string, protocol: number | null) {
  await write(db, (q) =>
    q.orm.update(q.t.runner).set({ isolation: "issue_vm" }).where(eq(q.t.runner.id, runnerId)),
  );
  if (protocol !== null)
    await recordRunnerAccountCapability(db, runnerId, { protocol, bindings: [] }, NOW);
}

async function exhaust(
  db: Db,
  bindingId: string,
  sourceId: string,
  observedAt: number,
  resetsAt: number | null = null,
) {
  return await recordAccountObservation(db, {
    bindingId,
    source: "result",
    sourceId,
    observedAt,
    now: observedAt,
    state: "exhausted",
    resetsAt,
  });
}

async function attempt(db: Db, commandId: string, bindingId: string, startedAt: number) {
  const [binding] = await db.run((q) =>
    q.all(
      q.orm
        .select({
          accountId: q.t.agentAccountBinding.accountId,
          runnerId: q.t.agentAccountBinding.runnerId,
          agent: q.t.agentAccountBinding.agent,
        })
        .from(q.t.agentAccountBinding)
        .where(eq(q.t.agentAccountBinding.id, bindingId)),
    ),
  );
  const { accountId, runnerId, agent } = binding!;
  await write(db, (q) =>
    q.orm.insert(q.t.runnerExecutionUsage).values({
      commandId,
      runnerId,
      ownerUserId: "U1",
      agent,
      role: "implementer",
      purpose: "work",
      startedAt,
    }),
  );
  await write(db, (q) =>
    q.orm.insert(q.t.runnerCommandAccount).values({
      commandId,
      workspaceId: "W1",
      runnerId,
      agent,
      accountId,
      bindingId,
      named: 1,
      recordedAt: startedAt,
    }),
  );
  await write(db, (q) =>
    q.orm.insert(q.t.runnerCommand).values({
      id: commandId,
      runnerId,
      kind: "probe",
      envelope: "{}",
      expiresAt: startedAt + 3_600_000,
    }),
  );
}

test("the same account on two runners shares a quota cooldown; other accounts and providers stay ready", async () => {
  const { db, bindings } = await fixture();
  const reset = NOW + 2 * 3_600_000;
  expect(await exhaust(db, bindings.a1, "cmd-1", NOW, reset)).toEqual({ quota: "applied" });
  for (const bindingId of [bindings.a1, bindings.a2])
    expect(await bindingReadiness(db, { bindingId, now: NOW + 1 })).toEqual({
      ready: false,
      reason: "exhausted",
      until: reset + ACCOUNT_RESET_SLACK_MS,
    });
  for (const bindingId of [bindings.b1, bindings.c2])
    expect(await bindingReadiness(db, { bindingId, now: NOW + 1 })).toMatchObject({ ready: true });
});

test("a sign-in failure disables only its binding until a successful repair", async () => {
  const { db, bindings } = await fixture();
  await recordAccountObservation(db, {
    bindingId: bindings.a1,
    source: "result",
    sourceId: "cmd-1",
    observedAt: NOW,
    now: NOW,
    state: "auth_required",
  });
  const late = NOW + 30 * 86_400_000;
  await seen(db, late);
  expect(await bindingReadiness(db, { bindingId: bindings.a1, now: late })).toEqual({
    ready: false,
    reason: "auth-required",
    until: null,
  });
  expect(await bindingReadiness(db, { bindingId: bindings.a2, now: late })).toMatchObject({
    ready: true,
  });
  await recordAccountObservation(db, {
    bindingId: bindings.a1,
    source: "sign_in",
    sourceId: "login-1",
    observedAt: late,
    now: late,
    state: "ok",
    clears: ["auth"],
  });
  expect(await bindingReadiness(db, { bindingId: bindings.a1, now: late })).toMatchObject({
    ready: true,
  });
});

test("a stale or late success cannot erase a newer failure, and a repeat changes nothing", async () => {
  const { db, bindings } = await fixture();
  await recordAccountObservation(db, {
    bindingId: bindings.a1,
    source: "result",
    sourceId: "cmd-2",
    observedAt: NOW + 10,
    now: NOW + 10,
    state: "auth_required",
  });
  expect(
    await recordAccountObservation(db, {
      bindingId: bindings.a1,
      source: "login_check",
      sourceId: "check-1",
      observedAt: NOW,
      now: NOW + 20,
      state: "ok",
      clears: ["auth"],
    }),
  ).toEqual({ auth: "stale" });
  expect(
    await recordAccountObservation(db, {
      bindingId: bindings.a1,
      source: "login_check",
      sourceId: "check-2",
      observedAt: NOW + 10,
      now: NOW + 20,
      state: "ok",
      clears: ["auth"],
    }),
  ).toEqual({ auth: "stale" });
  expect(await bindingReadiness(db, { bindingId: bindings.a1, now: NOW + 20 })).toMatchObject({
    reason: "auth-required",
  });

  await exhaust(db, bindings.a1, "cmd-3", NOW);
  const before = (await bindingAccountHealth(db, bindings.a1)).find((row) => row.kind === "quota");
  expect(await exhaust(db, bindings.a1, "cmd-3", NOW)).toEqual({ quota: "duplicate" });
  expect(await exhaust(db, bindings.a2, "cmd-3", NOW)).toEqual({ quota: "duplicate" });
  expect((await bindingAccountHealth(db, bindings.a1)).find((row) => row.kind === "quota")).toEqual(
    before,
  );
  expect(before).toMatchObject({ failures: 1, sourceId: "cmd-3", bindingId: bindings.a1 });
});

test("a success cannot re-enable a removed binding or a disabled account", async () => {
  const { db, bindings, accounts } = await fixture();
  await removeAgentBinding(db, { workspaceId: "W1", bindingId: bindings.a1, now: NOW });
  expect(
    await recordAccountObservation(db, {
      bindingId: bindings.a1,
      source: "login_check",
      sourceId: "check-1",
      observedAt: NOW + 1,
      now: NOW + 1,
      state: "ok",
      clears: ["auth", "quota"],
    }),
  ).toEqual({ auth: "removed", quota: "removed" });
  expect(await bindingReadiness(db, { bindingId: bindings.a1, now: NOW + 1 })).toMatchObject({
    reason: "removed",
  });
  await setAgentAccountEnabled(db, {
    workspaceId: "W1",
    accountId: accounts.b,
    enabled: false,
    now: NOW,
  });
  expect(await bindingReadiness(db, { bindingId: bindings.b1, now: NOW + 1 })).toMatchObject({
    reason: "disabled",
  });
  await setRunner(db, { status: "revoked", revokedAt: NOW }, "R2");
  expect(await bindingReadiness(db, { bindingId: bindings.c2, now: NOW + 1 })).toMatchObject({
    reason: "revoked",
  });
});

test("exhausted, auth-required, offline, busy, paused, restricted and unsupported-model stay distinct", async () => {
  const { db, bindings, accounts } = await fixture();
  const reason = async (bindingId: string, model?: string) => {
    const readiness = await bindingReadiness(db, { bindingId, model: model ?? null, now: NOW + 1 });
    return readiness.ready ? "ready" : readiness.reason;
  };
  await recordAccountObservation(db, {
    bindingId: bindings.b1,
    source: "result",
    sourceId: "cmd-model",
    observedAt: NOW,
    now: NOW,
    state: "unsupported_model",
    model: "opus-9",
  });
  expect(await reason(bindings.b1, "opus-9")).toBe("unsupported-model");
  expect(await reason(bindings.b1, "sonnet-9")).toBe("ready");
  await exhaust(db, bindings.a1, "cmd-quota", NOW);
  expect(await reason(bindings.a1)).toBe("exhausted");
  await recordAccountObservation(db, {
    bindingId: bindings.a2,
    source: "result",
    sourceId: "cmd-auth",
    observedAt: NOW + 1,
    now: NOW + 1,
    state: "auth_required",
  });
  expect(await reason(bindings.a2)).toBe("auth-required");
  await setRunner(db, { lastSeenAt: NOW - 120_000 }, "R3");
  const r3 = (
    await bindAgentAccount(db, {
      userId: "U1",
      workspaceId: "W1",
      accountId: accounts.c,
      runnerId: "R3",
      now: NOW,
    })
  ).id;
  expect(await reason(r3)).toBe("offline");
  await setRunner(db, { lastSeenAt: NOW, status: "paused" }, "R3");
  expect(await reason(r3)).toBe("paused");
  await setRunner(db, { status: "active" }, "R3");
  await limitAccount(db, accounts.c, 1);
  await attempt(db, "cmd-running", bindings.c2, NOW);
  expect(await reason(r3)).toBe("busy");
  await recordAccountObservation(db, {
    bindingId: bindings.c2,
    source: "result",
    sourceId: "cmd-overloaded",
    observedAt: NOW,
    now: NOW,
    state: "restricted",
  });
  expect(await reason(r3)).toBe("provider-restricted");
  expect(await reason(bindings.b1, "sonnet-9")).toBe("ready");
});

test("an unsupported model backs off from 15 minutes and check now or ok makes it placeable", async () => {
  const { db, bindings, accounts } = await fixture();
  const unsupported = (sourceId: string, at: number) =>
    recordAccountObservation(db, {
      bindingId: bindings.b1,
      source: "result",
      sourceId,
      observedAt: at,
      now: at,
      state: "unsupported_model",
      model: "opus-9",
    });
  const row = async () => (await bindingAccountHealth(db, bindings.b1, "opus-9"))[0];
  const ready = async (now: number) => {
    await setRunner(db, { lastSeenAt: now }, "R1");
    return (await bindingReadiness(db, { bindingId: bindings.b1, model: "opus-9", now })).ready;
  };
  let at = NOW;
  for (let failure = 1; failure <= 6; failure++) {
    await unsupported(`cmd-model-${failure}`, at);
    const mark = (await row())!;
    const nominal = Math.min(ACCOUNT_RECHECK_BASE_MS * 2 ** (failure - 1), ACCOUNT_RECHECK_MAX_MS);
    expect(mark.failures).toBe(failure);
    expect(mark.nextCheckAt! - at).toBe(accountRecheckDelay(mark.scopeId, failure));
    expect(mark.nextCheckAt! - at).toBeGreaterThanOrEqual(nominal * 0.8);
    expect(mark.nextCheckAt! - at).toBeLessThanOrEqual(nominal * 1.2);
    expect(await ready(mark.nextCheckAt! - 1)).toBe(false);
    expect(await ready(mark.nextCheckAt!)).toBe(true);
    at = mark.nextCheckAt!;
  }

  at += 1;
  await unsupported("cmd-model-again", at);
  expect(await ready(at + 1)).toBe(false);
  await db.run((q) => resumeAccountHealthNowSteps(q, "codex", null, at + 1, accounts.b));
  expect(await ready(at + 1)).toBe(false);
  await db.run((q) => resumeAccountHealthNowSteps(q, "claude", null, at + 1, accounts.b));
  expect((await row())!.nextCheckAt).toBe(at + 1);
  expect(await ready(at + 1)).toBe(true);

  await unsupported("cmd-model-last", at + 2);
  expect(await ready(at + 3)).toBe(false);
  await recordAccountObservation(db, {
    bindingId: bindings.b1,
    source: "result",
    sourceId: "cmd-model-ok",
    observedAt: at + 3,
    now: at + 3,
    state: "ok",
    model: "opus-9",
    clears: ["model"],
  });
  expect((await row())!).toMatchObject({ state: "ok", failures: 0 });
  expect(await ready(at + 3)).toBe(true);
});

test("a central Claude account without a stored credential needs sign-in", async () => {
  const { db, accounts, bindings } = await fixture();
  const runners = () =>
    db.run((q) =>
      eligibleRunnersSteps(q, {
        workspaceId: "W1",
        teamId: "T1",
        ownerUserId: "U1",
        agent: "claude",
        purpose: "work",
        now: NOW,
      }),
    );
  for (const runnerId of ["R1", "R2", "R3"])
    await write(db, (q) => currentRunnerHost(q, runnerId, NOW));
  for (const runnerId of ["R1", "R2", "R3"])
    await issueVm(db, runnerId, RUNNER_MEMORY_ACCOUNT_PROTOCOL);
  const credential = (q: Q) => q.t.agentAccountCredential;
  await write(db, (q) =>
    q.orm.delete(credential(q)).where(eq(credential(q).accountId, accounts.a)),
  );
  expect(await bindingReadiness(db, { bindingId: bindings.a1, now: NOW })).toEqual({
    ready: false,
    reason: "auth-required",
    until: null,
  });
  expect(await bindingReadiness(db, { bindingId: bindings.b1, now: NOW })).toMatchObject({
    ready: true,
  });
  expect((await runners()).map((runner) => [runner.id, runner.eligible, runner.reason])).toEqual([
    ["R1", true, "issue-vm"],
    ["R2", false, "auth-expired"],
    ["R3", false, "agent-not-signed-in"],
  ]);
  await write(db, (q) =>
    q.orm.delete(credential(q)).where(eq(credential(q).accountId, accounts.b)),
  );
  expect((await runners()).some((runner) => runner.eligible)).toBe(false);
});

test("a provider restriction cannot be bypassed by rotating to another account", async () => {
  const { db, bindings } = await fixture();
  await recordAccountObservation(db, {
    bindingId: bindings.a1,
    source: "result",
    sourceId: "cmd-1",
    observedAt: NOW,
    now: NOW,
    state: "restricted",
  });
  for (const bindingId of [bindings.a1, bindings.a2, bindings.b1])
    expect(await bindingReadiness(db, { bindingId, now: NOW + 1 })).toMatchObject({
      reason: "provider-restricted",
    });
  expect(await bindingReadiness(db, { bindingId: bindings.c2, now: NOW + 1 })).toMatchObject({
    ready: true,
  });
});

test("an outage of one provider holds only the work that uses its key", async () => {
  const { db, accounts, bindings } = await fixture();
  const useKey = (id: string, provider: string) =>
    write(db, (q) =>
      q.orm
        .update(q.t.agentAccount)
        .set({ auth: "api_key", signInMethod: provider })
        .where(eq(q.t.agentAccount.id, id)),
    );
  const overloaded = (bindingId: string, sourceId: string) =>
    recordAccountObservation(db, {
      ...{ bindingId, sourceId, source: "result", state: "restricted" },
      ...{ observedAt: NOW, now: NOW },
    });
  const ready = async (bindingId: string) =>
    (await bindingReadiness(db, { bindingId, now: NOW + 1 })).ready;
  await useKey(accounts.a, "north");
  await overloaded(bindings.a1, "cmd-north");
  expect(await ready(bindings.a2)).toBe(false);
  expect(await ready(bindings.b1)).toBe(true);
  await useKey(accounts.a, "south");
  expect(await ready(bindings.a2)).toBe(true);
  await overloaded(bindings.b1, "cmd-plan");
  expect(await ready(bindings.b1)).toBe(false);
  expect(await ready(bindings.a2)).toBe(true);
});

test("an unknown reset backs off with bounded jitter instead of a fixed retry", async () => {
  const { db, bindings, accounts } = await fixture();
  const delays: number[] = [];
  let at = NOW;
  for (let failure = 1; failure <= 8; failure++) {
    await exhaust(db, bindings.a1, `cmd-${failure}`, at);
    const row = (await bindingAccountHealth(db, bindings.a1)).find(
      (entry) => entry.kind === "quota",
    )!;
    expect(row.failures).toBe(failure);
    expect(row.nextCheckAt! - at).toBe(accountRecheckDelay(accounts.a, failure));
    delays.push(row.nextCheckAt! - at);
    at = row.nextCheckAt!;
  }
  const nominal = (failure: number) =>
    Math.min(ACCOUNT_RECHECK_BASE_MS * 2 ** (failure - 1), ACCOUNT_RECHECK_MAX_MS);
  delays.forEach((delay, index) => {
    expect(delay).toBeGreaterThanOrEqual(nominal(index + 1) * 0.8);
    expect(delay).toBeLessThanOrEqual(nominal(index + 1) * 1.2);
  });
  expect(Math.max(...delays)).toBeLessThanOrEqual(ACCOUNT_RECHECK_MAX_MS * 1.2);
  expect(accountRecheckDelay(accounts.a, 3)).toBe(accountRecheckDelay(accounts.a, 3));
  expect(
    new Set([accounts.a, accounts.b, accounts.c].map((id) => accountRecheckDelay(id, 1))).size,
  ).toBeGreaterThan(1);
});

test("a due recheck admits one real attempt; the others keep waiting for its result", async () => {
  const { db, bindings } = await fixture();
  await exhaust(db, bindings.a1, "cmd-1", NOW);
  const due = (await bindingAccountHealth(db, bindings.a1))[0]!.nextCheckAt!;
  await seen(db, due);
  expect(await bindingReadiness(db, { bindingId: bindings.a2, now: due - 1 })).toMatchObject({
    reason: "exhausted",
  });
  expect(await bindingReadiness(db, { bindingId: bindings.a2, now: due })).toEqual({
    ready: true,
    low: false,
    revalidating: true,
  });
  await attempt(db, "cmd-recheck", bindings.a2, due);
  expect(await bindingReadiness(db, { bindingId: bindings.a1, now: due + 1 })).toEqual({
    ready: false,
    reason: "exhausted",
    until: null,
  });
  await write(db, (q) =>
    q.orm
      .update(q.t.runnerExecutionUsage)
      .set({ endedAt: due + 5 })
      .where(eq(q.t.runnerExecutionUsage.commandId, "cmd-recheck")),
  );
  await recordAccountObservation(db, {
    bindingId: bindings.a2,
    source: "result",
    sourceId: "cmd-recheck",
    observedAt: due,
    now: due + 5,
    state: "ok",
    clears: ["auth", "provider", "quota"],
  });
  expect(await bindingReadiness(db, { bindingId: bindings.a1, now: due + 6 })).toEqual({
    ready: true,
    low: false,
    revalidating: false,
  });
});

test("low quota is advisory and never blocks", async () => {
  const { db, bindings } = await fixture();
  await recordAccountObservation(db, {
    bindingId: bindings.a1,
    source: "result",
    sourceId: "cmd-1",
    observedAt: NOW,
    now: NOW,
    state: "low",
  });
  expect(await bindingReadiness(db, { bindingId: bindings.a2, now: NOW + 1 })).toEqual({
    ready: true,
    low: true,
    revalidating: false,
  });
});

test("cooldowns survive a restart and resume-now makes the account due", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-account-health-"));
  roots.push(root);
  const pgliteDir = join(root, "pglite");
  await copyMigratedPglite(pgliteDir);
  const first = await openStoreWithAgents({ url: null, pgliteDir });
  const { bindings } = await seed(first.store);
  await exhaust(first.store, bindings.a1, "cmd-1", NOW);
  await first.close();
  const database = await openStoreWithAgents({ url: null, pgliteDir });
  closers.push(database.close);
  const db = database.store;
  expect(await bindingReadiness(db, { bindingId: bindings.a2, now: NOW + 1 })).toMatchObject({
    reason: "exhausted",
  });
  expect(await exhaust(db, bindings.a1, "cmd-1", NOW)).toEqual({ quota: "duplicate" });
  await resumeAccountHealthNow(db, "claude", null, NOW + 2);
  expect(await bindingReadiness(db, { bindingId: bindings.a2, now: NOW + 2 })).toMatchObject({
    ready: true,
    revalidating: true,
  });
});

test("a usage-limit result shares its cooldown across the account and returns the recheck", async () => {
  const { db, bindings } = await fixture();
  const placement = createRunnerPlacement({ store: db, now: () => NOW + 50 });
  const finished = (input: Parameters<typeof placement.finishedSteps>[1]) =>
    db.transaction((q) => placement.finishedSteps(q, input));
  await attempt(db, "cmd-limit", bindings.a1, NOW);
  const outcome = await finished({
    commandId: "cmd-limit",
    runnerId: "R1",
    profile: { agent: "claude" },
    result: {
      executionId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      commandId: "cmd-limit",
      role: "implementer",
      stopReason: "error",
      timedOut: false,
      cancelled: false,
      authRequired: false,
      agentExited: true,
      agentFailure: { kind: "usage_limit" },
    },
    finishedAt: NOW + 40,
  });
  const recheckAt =
    NOW + 40 + accountRecheckDelay((await bindingAccountHealth(db, bindings.a1))[0]!.scopeId, 1);
  expect(outcome).toEqual({ retryable: true, usageLimit: { resetsAt: null, recheckAt } });
  expect(await bindingReadiness(db, { bindingId: bindings.a2, now: NOW + 41 })).toEqual({
    ready: false,
    reason: "exhausted",
    until: recheckAt,
  });
  expect(await bindingReadiness(db, { bindingId: bindings.b1, now: NOW + 41 })).toMatchObject({
    ready: true,
  });
  await attempt(db, "cmd-tests", bindings.b1, NOW + 41);
  await finished({
    commandId: "cmd-tests",
    runnerId: "R1",
    profile: { agent: "claude" },
    result: {
      executionId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      commandId: "cmd-tests",
      role: "implementer",
      stopReason: "end_turn",
      timedOut: false,
      cancelled: false,
      authRequired: false,
      agentExited: true,
      errorMessage: "bun test: 3 tests failed",
    },
    finishedAt: NOW + 45,
  });
  expect(await bindingAccountHealth(db, bindings.b1)).toEqual([]);
  await attempt(db, "cmd-lost", bindings.b1, NOW + 46);
  expect(
    await finished({
      commandId: "cmd-lost",
      runnerId: "R1",
      failure: "heartbeat_lost",
      finishedAt: NOW + 47,
    }),
  ).toEqual({ retryable: true });
  expect(await bindingAccountHealth(db, bindings.b1)).toEqual([]);
});

test("saving a new credential makes the account due now and lifts its agent cooldown", async () => {
  const { db, accounts, bindings } = await fixture();
  const secretsDir = mkdtempSync(join(tmpdir(), "paws-account-secrets-"));
  roots.push(secretsDir);
  await exhaust(db, bindings.a1, "cmd-old", NOW + 10, NOW + 86_400_000);
  await exhaust(db, bindings.b1, "cmd-b", NOW + 10, NOW + 86_400_000);
  await recordAccountObservation(db, {
    bindingId: bindings.a2,
    source: "login_check",
    sourceId: "login-a2",
    observedAt: NOW + 10,
    now: NOW + 10,
    state: "auth_required",
  });
  await write(db, (q) =>
    q.orm
      .insert(q.t.runnerAgentPolicy)
      .values(
        ["R1", "R3"].map((runnerId) => ({
          runnerId,
          agent: "claude",
          cooldownUntil: NOW + 86_400_000,
        })),
      )
      .onConflictDoUpdate({
        target: [q.t.runnerAgentPolicy.runnerId, q.t.runnerAgentPolicy.agent],
        set: { cooldownUntil: NOW + 86_400_000 },
      }),
  );
  expect(await bindingReadiness(db, { bindingId: bindings.a1, now: NOW + 20 })).toMatchObject({
    reason: "exhausted",
  });
  expect(await bindingReadiness(db, { bindingId: bindings.a2, now: NOW + 20 })).toMatchObject({
    reason: "auth-required",
  });
  expect(
    await db.transaction((q) =>
      writeAgentCredentialSteps(q, secretsDir, {
        accountId: accounts.a,
        runnerId: null,
        version: 2,
        blob: "[]",
        now: NOW + 20,
        replaced: true,
      }),
    ),
  ).toBe("written");
  const rows = await db.run((q) =>
    q.all(
      q.orm
        .select({
          scopeId: q.t.agentAccountHealth.scopeId,
          nextCheckAt: q.t.agentAccountHealth.nextCheckAt,
        })
        .from(q.t.agentAccountHealth),
    ),
  );
  expect(new Map(rows.map((row) => [row.scopeId, row.nextCheckAt]))).toEqual(
    new Map([
      [accounts.a, NOW + 20],
      [accounts.b, NOW + 86_400_000 + ACCOUNT_RESET_SLACK_MS],
      [bindings.a2, NOW + 20],
    ]),
  );
  const cooldowns = await db.run((q) =>
    q.all(
      q.orm
        .select({
          runnerId: q.t.runnerAgentPolicy.runnerId,
          until: q.t.runnerAgentPolicy.cooldownUntil,
        })
        .from(q.t.runnerAgentPolicy),
    ),
  );
  expect(new Map(cooldowns.map((row) => [row.runnerId, row.until]))).toEqual(
    new Map([
      ["R1", 0],
      ["R2", 0],
      ["R3", NOW + 86_400_000],
    ]),
  );
  expect(await bindingReadiness(db, { bindingId: bindings.a2, now: NOW + 21 })).toMatchObject({
    ready: true,
    revalidating: true,
  });
});

test("a usage-limit result from a turn started before the credential was saved pauses only that run", async () => {
  const { db, bindings } = await fixture();
  const placement = createRunnerPlacement({ store: db, now: () => NOW + 50 });
  const limited = (commandId: string) =>
    db.transaction((q) =>
      placement.finishedSteps(q, {
        commandId,
        runnerId: "R1",
        profile: { agent: "claude" },
        result: {
          executionId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
          commandId,
          role: "implementer",
          stopReason: "error",
          timedOut: false,
          cancelled: false,
          authRequired: false,
          agentExited: true,
          agentFailure: { kind: "usage_limit" },
        },
        finishedAt: NOW + 40,
      }),
    );
  await attempt(db, "cmd-before", bindings.a1, NOW - 10);
  expect(await limited("cmd-before")).toEqual({ retryable: true, usageLimit: { resetsAt: null } });
  expect(await bindingAccountHealth(db, bindings.a1)).toEqual([]);
  expect(await bindingReadiness(db, { bindingId: bindings.a2, now: NOW + 41 })).toMatchObject({
    ready: true,
  });
  await attempt(db, "cmd-after", bindings.a1, NOW + 1);
  expect(await limited("cmd-after")).toMatchObject({ retryable: true });
  expect(await bindingReadiness(db, { bindingId: bindings.a2, now: NOW + 41 })).toMatchObject({
    ready: false,
    reason: "exhausted",
  });
});

test("failures are classified so only account problems change account health", () => {
  const result = (overrides: Partial<RunnerResult>): RunnerResult => ({
    executionId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
    commandId: "cmd",
    role: "implementer",
    stopReason: "end_turn",
    timedOut: false,
    cancelled: false,
    authRequired: false,
    agentExited: true,
    ...overrides,
  });
  const kind = (input: Parameters<typeof classifyAgentFailure>[0]) =>
    classifyAgentFailure(input).kind;
  expect(kind({ result: result({}), now: NOW })).toBe("ok");
  expect(kind({ result: result({ authRequired: true }), now: NOW })).toBe("auth");
  const kinds: Record<string, ReturnType<typeof kind>> = {
    usage_limit: "quota",
    signed_out: "auth",
    provider: "provider",
    model_missing: "model",
    context_too_long: "task",
    refusal: "task",
    unknown: "task",
  };
  for (const [failure, expected] of Object.entries(kinds)) {
    const agentFailure = { kind: failure } as NonNullable<RunnerResult["agentFailure"]>;
    expect(kind({ result: result({ stopReason: "error", agentFailure }), now: NOW })).toBe(
      expected,
    );
  }
  // Why: The message never decides, also when it reads like a spent limit.
  for (const errorMessage of ["insufficient_quota", "API error 529 overloaded_error"])
    expect(kind({ result: result({ stopReason: "error", errorMessage }), now: NOW })).toBe("task");
  expect(kind({ failure: "heartbeat_lost", now: NOW })).toBe("runner");
  expect(kind({ failure: "timeout", now: NOW })).toBe("runner");
  expect(
    kind({ result: result({ stopReason: "end_turn", errorMessage: "3 tests failed" }), now: NOW }),
  ).toBe("task");
  const quota = (resetsAt?: number) =>
    classifyAgentFailure({
      result: result({
        stopReason: "error",
        agentFailure: { kind: "usage_limit", ...(resetsAt ? { resetsAt } : {}) },
      }),
      now: NOW,
    }).quota;
  expect(quota(NOW + 5)).toMatchObject({ resetsAt: NOW + 5, cooldownUntil: NOW + 5 });
  for (const at of [undefined, NOW - 5])
    expect(quota(at)).toMatchObject({ resetsAt: null, cooldownUntil: NOW + 900_000 });
});

for (const source of ["login_check", "sign_in"] as const)
  test(`${source} success wakes a setup hold, but stale success does not`, async () => {
    const { db, bindings } = await fixture();
    await recordAccountObservation(db, {
      bindingId: bindings.a1,
      source: "result",
      sourceId: "expired",
      observedAt: NOW,
      now: NOW,
      state: "auth_required",
    });
    await insertQueuedItem(db, { id: "held", now: NOW });
    await holdForRunnerSetup(db, {
      itemId: "held",
      ownerUserId: "U1",
      runnerId: "R1",
      reason: "agent-not-signed-in",
      agent: "claude",
      now: NOW,
    });
    const success = (observedAt: number) =>
      recordAccountObservation(db, {
        bindingId: bindings.a1,
        source,
        sourceId: `${source}-${observedAt}`,
        observedAt,
        now: NOW + 2,
        state: "ok",
        clears: ["auth"],
      });
    const checks = async () =>
      (await listJobs(db)).filter((job) => job.queue === "runner_setup.check");
    await success(NOW - 1);
    expect(await checks()).toHaveLength(0);
    await success(NOW + 1);
    expect(await checks()).toMatchObject([{ payload: { ownerUserId: "U1" }, status: "pending" }]);
  });

test("an issue VM runner gets account work only while it keeps sign-ins in memory", async () => {
  const { db, bindings } = await fixture();
  const reason = async (bindingId: string) => {
    const readiness = await bindingReadiness(db, { bindingId, now: NOW + 1 });
    return readiness.ready ? "ready" : readiness.reason;
  };
  await issueVm(db, "R1", null);
  expect(await reason(bindings.a1)).toBe("sign-ins-on-disk");
  await issueVm(db, "R1", RUNNER_MEMORY_ACCOUNT_PROTOCOL - 1);
  expect(await reason(bindings.a1)).toBe("sign-ins-on-disk");
  expect(await reason(bindings.a2)).toBe("ready");
  await issueVm(db, "R1", RUNNER_MEMORY_ACCOUNT_PROTOCOL);
  expect(await reason(bindings.a1)).toBe("ready");
});

test("an account command on an issue VM runner that keeps sign-ins on disk is refused", async () => {
  const { db, bindings } = await fixture();
  const unsupported = () =>
    db.run((q) => runnerAccountUnsupportedSteps(q, "R1", bindings.a1, "claude"));
  const report = (protocol: number) =>
    recordRunnerAccountCapability(
      db,
      "R1",
      { protocol, bindings: [{ bindingId: bindings.a1, agent: "claude" }] },
      NOW,
    );
  await report(RUNNER_MEMORY_ACCOUNT_PROTOCOL - 1);
  expect(await unsupported()).toBeNull();
  await issueVm(db, "R1", null);
  expect(await unsupported()).toMatchObject({ code: "sign_ins_on_disk" });
  await report(RUNNER_MEMORY_ACCOUNT_PROTOCOL);
  expect(await unsupported()).toBeNull();
});

test("three live runs do not block an issue VM, and a VM turn does not block the normal runner", async () => {
  const { db, bindings, accounts } = await fixture();
  await issueVm(db, "R2", RUNNER_MEMORY_ACCOUNT_PROTOCOL);
  for (const id of ["normal-1", "normal-2", "normal-3"]) await attempt(db, id, bindings.a1, NOW);
  const ready = (bindingId: string) =>
    bindingReadiness(db, { bindingId, now: NOW + 1, runnerCapacity: false });
  expect(await ready(bindings.a2)).toMatchObject({ ready: true });
  const account = { accountId: accounts.a, bindingId: bindings.a2 };
  for (const command of [
    { type: "login_check", agent: "claude" },
    { type: "probe", profile: { agent: "claude", model: null } },
  ] as const) {
    expect(
      await recordCommandAccount(
        db,
        {
          ...command,
          id: command.type,
          runnerId: "R2",
          workspaceId: "W1",
          issuedAt: NOW,
          expiresAt: NOW + 60_000,
          account,
        },
        NOW,
      ),
    ).toMatchObject(account);
  }
  await attempt(db, "vm-turn", bindings.a2, NOW);
  expect(await ready(bindings.a1)).toMatchObject({ ready: true });
  await limitAccount(db, accounts.a, 4);
  for (const binding of [bindings.a1, bindings.a2])
    expect(await ready(binding)).toMatchObject({ ready: false, reason: "busy" });
});

test("a third issue VM records a run, review and probe while two other VMs use the account", async () => {
  const { db, bindings, accounts } = await fixture();
  for (const runner of ["R1", "R2", "R3"])
    await issueVm(db, runner, RUNNER_MEMORY_ACCOUNT_PROTOCOL);
  await setRunner(db, { lastSeenAt: NOW }, "R3");
  const { id: bindingId } = await bindAgentAccount(db, {
    userId: "U1",
    workspaceId: "W1",
    accountId: accounts.a,
    runnerId: "R3",
    now: NOW,
  });
  await attempt(db, "vm-1", bindings.a1, NOW);
  await attempt(db, "vm-2", bindings.a2, NOW);
  expect(await bindingReadiness(db, { bindingId, now: NOW })).toMatchObject({ ready: true });

  const account = { accountId: accounts.a, bindingId };
  const turn = {
    runId: "run-3",
    itemId: "item-3",
    generation: 1,
    repository: { id: "fixture/fixture", baseSha: "a".repeat(40) },
    prompt: "Fixture turn",
  };
  for (const command of [
    { type: "run", ...turn },
    { type: "review", ...turn },
    { type: "probe" },
  ] as const) {
    expect(
      await recordCommandAccount(
        db,
        {
          ...command,
          profile: { agent: "claude", model: null },
          id: command.type,
          runnerId: "R3",
          workspaceId: "W1",
          issuedAt: NOW,
          expiresAt: NOW + 60_000,
          account,
        },
        NOW,
      ),
    ).toMatchObject(account);
  }
});
