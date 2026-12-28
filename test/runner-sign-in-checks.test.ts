import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import {
  bindAgentAccount,
  bindingAccountHealth,
  createAgentAccount,
  listAgentBindings,
  putWorkspaceUser,
  recordLinearInstallation,
  recordAccountObservation,
  recordRunnerCapacity,
  recordRunnerAccountCapability,
  recordRunnerAgentUsage,
  runnerAgentUsage,
  setAgentAccountEnabled,
  syncWorkspaceMember,
  type Q,
} from "../src/db";
import { bindingReadinessSteps } from "../src/runner-placement";
import { createRunnerWork } from "../src/runner-work";
import { createRunnerHealth } from "../src/runner-health";
import { legacyHelper } from "./legacy-runner-helper";
import { createRunnerHelpers } from "../src/runner-helpers";
import { workspaceId, type WorkspacePrincipal } from "../src/workspace";
import { RunnerHealthResultSchema, type RunnerCommand } from "../src/runner-protocol";
import { seed, signInFixtureRunner } from "./pglite-fixtures";
import { pgliteServer, tempStore } from "./pglite";

const stores: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
});

type AgentPolicy = Partial<Q["t"]["runnerAgentPolicy"]["$inferInsert"]>;

async function fixture(database?: Awaited<ReturnType<typeof tempStore>>) {
  const store = database ?? (await tempStore());
  stores.push(store);
  const { db } = store;
  let at = 1_800_000_000_000;
  const workspace = workspaceId();
  await seed(db, (q) =>
    q.orm.insert(q.t.workspace).values({
      id: workspace,
      linearOrganizationId: "sign-in-org",
      name: "Sign-in",
      createdAt: at,
    }),
  );
  const userId = await putWorkspaceUser(db, {
    id: workspaceId(),
    linearUserId: "sign-in-owner",
    name: "Owner",
    email: "owner@example.invalid",
  });
  await syncWorkspaceMember(db, {
    workspaceId: workspace,
    userId,
    role: "admin",
    active: true,
    teamIds: [],
    now: at,
  });
  const owner: WorkspacePrincipal = {
    workspaceId: workspace,
    userId,
    role: "admin",
    teamIds: [],
    authenticatedAt: at,
  };
  const work = createRunnerWork({
    store: db,
    keyId: "sign-in",
    privateKey: generateKeyPairSync("ed25519").privateKey,
    eventKey: Buffer.alloc(32, 7),
    now: () => at,
  });
  const health = createRunnerHealth({ store: db, work, now: () => at });
  const runner = async (
    status: "active" | "paused" | "draining" | "revoked" = "active",
    lastSeenAt: number | null = at,
    agents: readonly string[] = ["claude", "codex", "grok", "opencode"],
  ) => {
    const id = workspaceId();
    await seed(
      db,
      (q) =>
        q.orm.insert(q.t.runner).values({
          id,
          workspaceId: workspace,
          ownerUserId: userId,
          name: `Runner ${status}`,
          status,
          createdAt: at,
          lastSeenAt,
          revokedAt: status === "revoked" ? at : null,
        }),
      (q) =>
        q.orm
          .insert(q.t.runnerHostStatus)
          .values({ runnerId: id, runnerVersion: "0.1.84", reportedAt: at }),
    );
    if (status !== "revoked") for (const agent of agents) await signInFixtureRunner(db, id, agent);
    return id;
  };
  const checks = async (runnerId?: string) =>
    (
      await db.run((q) =>
        q.all(
          q.orm
            .select({ envelope: q.t.runnerCommand.envelope })
            .from(q.t.runnerCommand)
            .where(eq(q.t.runnerCommand.kind, "login_check"))
            .orderBy(asc(q.t.runnerCommand.ordinal)),
        ),
      )
    )
      .map(
        (row) =>
          JSON.parse(
            Buffer.from((row.envelope as { payload: string }).payload, "base64url").toString(),
          ) as Extract<RunnerCommand, { type: "login_check" }>,
      )
      .filter((command) => !runnerId || command.runnerId === runnerId);
  const answer = (
    command: {
      id: string;
      runnerId: string;
      agent: string;
      account?: { accountId: string; bindingId: string };
    },
    authenticated = true,
    limits?: { window: string; usedPercent: number; resetsAt: number | null }[],
  ) =>
    health.submit(command.runnerId, {
      executionId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      commandId: command.id,
      role: "implementer",
      stopReason: "end_turn",
      timedOut: false,
      cancelled: false,
      authRequired: false,
      agentExited: true,
      ...(command.account ? { account: command.account } : {}),
      login: {
        agent: command.agent as "claude",
        authenticated,
        method: authenticated ? "subscription" : "none",
      },
      ...(limits ? { agentLimits: limits } : {}),
    });
  const seen = (runnerId: string) =>
    seed(db, (q) =>
      q.orm.update(q.t.runner).set({ lastSeenAt: at }).where(eq(q.t.runner.id, runnerId)),
    );
  const setPolicy = (runnerId: string, agent: string, values: AgentPolicy) =>
    seed(db, (q) =>
      q.orm
        .insert(q.t.runnerAgentPolicy)
        .values({ runnerId, agent, ...values })
        .onConflictDoUpdate({
          target: [q.t.runnerAgentPolicy.runnerId, q.t.runnerAgentPolicy.agent],
          set: values,
        }),
    );
  const policy = async (runnerId: string, agent: string) =>
    await db.run((q) =>
      q.one(
        q.orm
          .select()
          .from(q.t.runnerAgentPolicy)
          .where(
            and(
              eq(q.t.runnerAgentPolicy.runnerId, runnerId),
              eq(q.t.runnerAgentPolicy.agent, agent),
            ),
          ),
      ),
    );
  const used = (runnerId: string, agent: string, usedAt = at) =>
    setPolicy(runnerId, agent, { lastUsedAt: usedAt });
  const helpers = createRunnerHelpers({
    store: db,
    keyId: "sign-in",
    privateKey: generateKeyPairSync("ed25519").privateKey,
    now: () => at,
  });
  const helper = async (runnerId: string, purpose: "classify" | "conversation" = "classify") => {
    const sessionId = crypto.randomUUID();
    await recordLinearInstallation(db, {
      organizationId: "sign-in-org",
      oauthClientId: "app",
      appUserId: "app-user",
      sessionId,
      teamId: "team",
      observedAtMs: at,
    });
    if (purpose !== "conversation") return legacyHelper(db, runnerId, sessionId, at);
    const { command } = await helpers.dispatch({
      runnerId,
      sessionId,
      purpose,
      profile: { agent: "claude", model: null },
      prompt: "Which repository does this belong to?",
      conversation: { itemId: "item", runId: "run", resumeSessionId: `claude-${sessionId}` },
    });
    return command;
  };
  const delivered = async (runnerId: string) =>
    (await work.commands(runnerId)).map((envelope) => {
      const command = JSON.parse(Buffer.from(envelope.payload, "base64url").toString()) as {
        id: string;
        type: string;
        runnerId: string;
        agent: string;
        account?: { accountId: string; bindingId: string };
      };
      return command;
    });
  return {
    db,
    owner,
    work,
    health,
    runner,
    setPolicy,
    policy,
    checks,
    answer,
    seen,
    used,
    helper,
    helpers,
    delivered,
    now: () => at,
    advance: (ms: number) => {
      at += ms;
    },
  };
}

function failLogin(
  f: Awaited<ReturnType<typeof fixture>>,
  check: Extract<RunnerCommand, { type: "login_check" }>,
  message: string,
  authRequired = false,
) {
  return f.health.submit(check.runnerId, {
    executionId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
    commandId: check.id,
    account: check.account!,
    role: "implementer",
    stopReason: "error",
    timedOut: false,
    cancelled: false,
    authRequired,
    agentExited: true,
    errorMessage: message,
    login: { agent: check.agent, authenticated: false, method: "none" },
  });
}

const libraryError =
  "node: error while loading shared libraries: libatomic.so.1: cannot open shared object file: No such file or directory";

test.each([
  [libraryError, false, "runtime-unavailable"],
  [
    "Claude Code could not start: bubblewrap is required for subprocess env scrubbing and isolation.",
    false,
    "runtime-unavailable",
  ],
  [libraryError, true, "auth-required"],
  ["Invalid API key · Please run /login", false, "auth-required"],
] as const)(
  "sign-in checks distinguish runtime errors from rejected credentials (%s, authRequired=%s)",
  async (message, authRequired, reason) => {
    const f = await fixture();
    const runnerId = await f.runner("active", f.now(), ["codex"]);
    await f.health.refresh();
    const [check] = await f.checks(runnerId);
    const bindingId = check!.account!.bindingId;
    const ready = () =>
      f.db.run((q) => bindingReadinessSteps(q, { bindingId, now: f.now(), runnerCapacity: false }));
    expect((await ready()).ready).toBe(true);
    await failLogin(f, check!, message, authRequired);
    expect(await ready()).toMatchObject({ ready: false, reason });
    if (reason === "runtime-unavailable") {
      const health = await bindingAccountHealth(f.db, bindingId);
      expect(health.some((h) => h.state === "auth_required")).toBe(false);
      expect(health.some((h) => h.state === "runner_fault")).toBe(true);
      expect((await f.health.read(runnerId, check!.id))?.errorMessage).toBe(
        "The agent runtime is unavailable on this runner.",
      );
      f.advance(5 * 60_000 + 1);
      await f.seen(runnerId);
      await f.health.refresh();
    } else {
      f.advance(100);
      await f.health.request(f.owner, runnerId, { type: "login_check", agent: "codex" });
    }
    const second = (await f.checks(runnerId)).at(-1)!;
    expect(second.id).not.toBe(check!.id);
    expect(second.account).toEqual(check!.account!);
    await f.answer(second);
    expect((await ready()).ready).toBe(true);
  },
);

test("a delayed runtime failure cannot block a newer successful sign-in check", async () => {
  const f = await fixture();
  const runnerId = await f.runner("active", f.now(), ["codex"]);
  await f.health.refresh();
  f.advance(100);
  await f.health.request(f.owner, runnerId, { type: "login_check", agent: "codex" });
  const [older, newer] = await f.checks(runnerId);
  await f.answer(newer!);
  await failLogin(f, older!, libraryError);
  expect(
    (await bindingAccountHealth(f.db, older!.account!.bindingId)).map((row) => row.state),
  ).toEqual(["ok"]);
});

test("a successful login check cannot clear a skills fault from a work command", async () => {
  const f = await fixture();
  const runnerId = await f.runner("active", f.now(), ["codex"]);
  await f.health.refresh();
  const [check] = await f.checks(runnerId);
  const bindingId = check!.account!.bindingId;
  await recordAccountObservation(f.db, {
    bindingId,
    source: "result",
    sourceId: "work",
    state: "runner_fault",
    observedAt: f.now() - 1,
    now: f.now(),
  });
  await f.answer(check!);
  expect(
    (await bindingAccountHealth(f.db, bindingId)).find((row) => row.kind === "runner")?.state,
  ).toBe("runner_fault");
});

test("background sign-in checks run once per agent per interval and never while one is in flight", async () => {
  const f = await fixture();
  const runnerId = await f.runner();
  await f.health.refresh();
  expect((await f.checks()).map((check) => check.agent)).toEqual(["claude", "codex", "opencode"]);
  expect((await f.checks()).every((check) => check.memberId === undefined)).toBe(true);
  await f.health.refresh();
  expect(await f.checks()).toHaveLength(3);
  const [claude, codex] = await f.checks();
  f.advance(10_000);
  await f.answer(claude!);
  await f.answer(codex!, false);
  await f.used(runnerId, "codex");

  f.advance(3 * 60_000);
  await f.seen(runnerId);
  await f.health.refresh();
  expect(await f.checks()).toHaveLength(3);

  f.advance(2 * 60_000 - 5_000);
  await f.seen(runnerId);
  await f.health.refresh();
  expect((await f.checks()).slice(3).map((check) => check.agent)).toEqual(["opencode"]);

  f.advance(10_000);
  await f.seen(runnerId);
  await f.health.refresh();
  expect((await f.checks()).slice(4).map((check) => check.agent)).toEqual(["codex"]);
  expect(
    await f.db.run((q) =>
      q.all(q.orm.select().from(q.t.runnerCommand).where(eq(q.t.runnerCommand.kind, "probe"))),
    ),
  ).toEqual([]);

  const inFlight = (await f.checks()).length;
  await f.work.enqueue({
    id: crypto.randomUUID(),
    type: "login_check",
    runnerId,
    workspaceId: f.owner.workspaceId,
    agent: "claude",
    issuedAt: f.now(),
    expiresAt: f.now() + 20 * 60_000,
  });
  f.advance(6 * 60_000);
  await f.seen(runnerId);
  await f.health.refresh();
  expect((await f.checks()).slice(inFlight + 1).map((check) => check.agent)).toEqual([
    "codex",
    "opencode",
  ]);
});

test("three signed-in agents get at most one passing check each in 30 minutes", async () => {
  const f = await fixture();
  const runnerId = await f.runner();
  await f.health.refresh();
  for (const check of await f.checks()) await f.answer(check);
  for (let minute = 5; minute <= 30; minute += 5) {
    f.advance(5 * 60_000);
    await f.seen(runnerId);
    await f.health.refresh();
    expect(await f.checks()).toHaveLength(3);
  }
  f.advance(1);
  await f.seen(runnerId);
  await f.health.refresh();
  expect((await f.checks()).slice(3).map((check) => check.agent)).toEqual([
    "claude",
    "codex",
    "opencode",
  ]);
});

test("a pending legacy helper is not redelivered and its result has no effect", async () => {
  const f = await fixture();
  const runnerId = await f.runner();
  await f.health.refresh();
  expect((await f.delivered(runnerId)).map(({ type }) => type)).toEqual(["login_check"]);
  const [first] = await f.delivered(runnerId);
  await f.work.acknowledge(runnerId, first!.id);
  await f.answer(first!);

  const helper = await f.helper(runnerId);
  expect(await f.helpers.commands(runnerId)).toHaveLength(0);
  await f.helpers.submit(runnerId, {
    commandId: helper.id,
    executionId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
    role: "implementer",
    stopReason: "end_turn",
    text: "obsolete",
    cancelled: false,
    timedOut: false,
    agentExited: true,
    authRequired: false,
  });
  expect(await f.helpers.result(helper.id)).toBeNull();
  expect(await f.delivered(runnerId)).toEqual([]);

  await f.helpers.acknowledge(runnerId, helper.id);
  expect(await f.delivered(runnerId)).toEqual([]);

  await f.helpers.finish(helper.id);
  expect((await f.delivered(runnerId)).map(({ type }) => type)).toEqual(["login_check"]);
});

test("a helper that expired unserved, or a conversation in its own lane, holds no check back", async () => {
  const f = await fixture();
  const runnerId = await f.runner();
  await recordRunnerCapacity(f.db, runnerId, 1, 1, 2);
  await f.health.refresh();
  await f.helper(runnerId, "conversation");
  expect((await f.delivered(runnerId)).map(({ type }) => type)).toEqual(["login_check"]);

  const g = await fixture();
  const other = await g.runner();
  await g.health.refresh();
  await g.helper(other);
  expect(await g.delivered(other)).toEqual([]);
  g.advance(60_001);
  expect((await g.delivered(other)).map(({ type }) => type)).toEqual(["login_check"]);
});

test("no check is queued while a helper waits for the lane", async () => {
  const f = await fixture();
  const runnerId = await f.runner();
  await f.helper(runnerId);
  await f.health.refresh();
  expect(await f.checks()).toHaveLength(0);
});

test("an agent whose check failed is still checked every 5 minutes", async () => {
  const f = await fixture();
  const runnerId = await f.runner();
  await f.health.refresh();
  const [claude, codex] = await f.checks();
  await f.answer(codex!, false);
  await f.answer(claude!, false);
  await f.used(runnerId, "codex");
  await f.used(runnerId, "claude");
  const count = async (agent: string) =>
    (await f.checks(runnerId)).filter((check) => check.agent === agent).length;
  for (let round = 1; round <= 3; round += 1) {
    f.advance(5 * 60_000 + 1);
    await f.seen(runnerId);
    await f.health.refresh();
    expect(await count("claude")).toBe(1 + round);
    expect(await count("codex")).toBe(1 + round);
    for (const agent of ["claude", "codex"])
      await f.answer(
        (await f.checks(runnerId)).findLast((check) => check.agent === agent)!,
        false,
      );
  }
});

test("a signed-out agent not used for a day is left alone, and one signed in is still checked", async () => {
  const f = await fixture();
  const runnerId = await f.runner();
  await f.health.refresh();
  const [claude, codex] = await f.checks();
  await f.answer(claude!);
  await f.answer(codex!, false);
  await f.used(runnerId, "codex", f.now() - 24 * 60 * 60_000);
  f.advance(31 * 60_000);
  await f.seen(runnerId);
  await f.health.refresh();
  const later = (await f.checks()).slice(3).map((check) => check.agent);
  expect(later).toContain("claude");
  expect(later).not.toContain("codex");
});

test("paused, draining, revoked and unseen runners are skipped", async () => {
  const f = await fixture();
  const active = await f.runner();
  for (const status of ["paused", "draining", "revoked"] as const) await f.runner(status);
  await f.runner("active", null);
  await f.runner("active", f.now() - 2 * 60_000);
  await f.health.refresh();
  expect(new Set((await f.checks()).map((check) => check.runnerId))).toEqual(new Set([active]));
});

test("a spent usage window marks the checked account exhausted until it resets", async () => {
  const f = await fixture();
  const runnerId = await f.runner("active", f.now(), ["claude"]);
  await f.health.refresh();
  const [claude] = await f.checks();
  const resetsAt = f.now() + 3_600_000;
  await f.answer(claude!, true, [
    { window: "5-hour", usedPercent: 100, resetsAt },
    { window: "Weekly", usedPercent: 46, resetsAt: null },
  ]);
  expect(
    (await bindingAccountHealth(f.db, claude!.account!.bindingId)).find(
      (row) => row.kind === "quota",
    ),
  ).toMatchObject({ state: "exhausted", resetsAt });
  expect((await runnerAgentUsage(f.db, runnerId, "claude"))?.limits).toEqual([
    { window: "5-hour", usedPercent: 100, resetsAt },
    { window: "Weekly", usedPercent: 46, resetsAt: null },
  ]);
});

test("a delayed account reading cannot clear a newer stop or replace the newer windows", async () => {
  const f = await fixture();
  const runnerId = await f.runner("active", f.now(), ["codex"]);
  await f.health.refresh();
  f.advance(100);
  await f.health.request(f.owner, runnerId, { type: "login_check", agent: "codex" });
  const [older, newer] = await f.checks(runnerId);
  expect(newer!.account).toEqual(older!.account);
  expect(newer!.issuedAt).toBeGreaterThan(older!.issuedAt);
  const spent = [{ window: "Weekly", usedPercent: 100, resetsAt: f.now() + 3_600_000 }];
  f.advance(100);
  await f.answer(newer!, true, spent);
  f.advance(100);
  await f.answer(older!, true, [{ ...spent[0]!, usedPercent: 0 }]);
  expect(
    (await bindingAccountHealth(f.db, newer!.account!.bindingId)).find(
      (row) => row.kind === "quota",
    )?.state,
  ).toBe("exhausted");
  expect(await runnerAgentUsage(f.db, runnerId, "codex")).toEqual({
    limits: spent,
    observedAt: newer!.issuedAt,
  });
});

test("a healthy answer tied with a quota stop cannot replace it, but a newer check can", async () => {
  const f = await fixture();
  const runnerId = await f.runner("active", f.now(), ["codex"]);
  const request = () =>
    f.health.request(f.owner, runnerId, { type: "login_check", agent: "codex" });
  await f.health.refresh();
  await request();
  const [first, second] = await f.checks(runnerId);
  expect(first!.issuedAt).toBe(second!.issuedAt);
  const spent = [{ window: "Weekly", usedPercent: 100, resetsAt: null }];
  const fresh = [{ window: "Weekly", usedPercent: 5, resetsAt: null }];
  await f.answer(second!, true, spent);
  await f.answer(first!, true, fresh);
  expect((await runnerAgentUsage(f.db, runnerId, "codex"))?.limits).toEqual(spent);
  f.advance(100);
  await request();
  await f.answer((await f.checks(runnerId))[2]!, true, fresh);
  expect((await runnerAgentUsage(f.db, runnerId, "codex"))?.limits).toEqual(fresh);
});

test("concurrent usage replies keep the newer stop after a sign-in without limits", async () => {
  const server = await pgliteServer();
  const f = await fixture({ db: server.store, close: server.close });
  const runnerId = await f.runner("active", f.now(), ["codex"]);
  for (let i = 0; i < 3; i++) {
    await f.health.request(f.owner, runnerId, { type: "login_check", agent: "codex" });
    f.advance(100);
  }
  const [older, newer, signIn] = await f.checks(runnerId);
  await f.answer(signIn!);
  const spent = [{ window: "Weekly", usedPercent: 100, resetsAt: null }];
  await Promise.all([
    f.answer(newer!, true, spent),
    f.answer(older!, true, [{ ...spent[0]!, usedPercent: 0 }]),
  ]);
  expect((await runnerAgentUsage(f.db, runnerId, "codex"))?.limits).toEqual(spent);
  expect(
    (await bindingAccountHealth(f.db, newer!.account!.bindingId)).find(
      (row) => row.kind === "quota",
    )?.state,
  ).toBe("exhausted");
});

test("usage windows accept only well-formed readings", () => {
  const schema = RunnerHealthResultSchema.shape.agentLimits;
  expect(schema.safeParse([{ window: "Weekly", usedPercent: 3, resetsAt: null }]).success).toBe(
    true,
  );
  expect(schema.safeParse([]).success).toBe(false);
  for (const bad of [
    { window: "5-hour", usedPercent: 101, resetsAt: null },
    { window: "", usedPercent: 5, resetsAt: null },
    { window: "5-hour", usedPercent: 5, resetsAt: 1.5 },
    { window: "5-hour", usedPercent: 5, resetsAt: null, balance: "855" },
  ])
    expect(schema.safeParse([bad]).success).toBe(false);
});

test("an older usage reading never replaces a newer one", async () => {
  const f = await fixture();
  const runnerId = await f.runner();
  const reading = (usedPercent: number) => [{ window: "Weekly", usedPercent, resetsAt: null }];
  const record = async (usedPercent: number, observedAt: number) =>
    await recordRunnerAgentUsage(f.db, {
      runnerId,
      agent: "codex",
      limits: reading(usedPercent),
      observedAt,
    });
  await record(40, 2_000);
  await record(10, 1_000);
  expect(await runnerAgentUsage(f.db, runnerId, "codex")).toEqual({
    limits: reading(40),
    observedAt: 2_000,
  });
  await record(55, 3_000);
  expect((await runnerAgentUsage(f.db, runnerId, "codex"))!.limits).toEqual(reading(55));
  expect(await runnerAgentUsage(f.db, runnerId, "claude")).toBeNull();
});
test("a sign-in check asked for after an auth error waits for the runner's answer", async () => {
  const f = await fixture();
  const runnerId = await f.runner();
  const signal = new AbortController().signal;
  for (const authenticated of [true, false]) {
    const pending = f.health.signedIn(runnerId, "claude", signal, 5);
    let command: Awaited<ReturnType<typeof f.checks>>[number] | undefined;
    while (!command) {
      await Bun.sleep(5);
      command = (await f.checks(runnerId)).at(authenticated ? 0 : 1);
    }
    f.advance(1_000);
    await f.answer(command, authenticated);
    expect(await pending).toBe(authenticated);
    f.advance(10 * 60_000);
  }
  expect(await f.health.signedIn(runnerId, "unknown-agent", signal)).toBe(false);
});

test("a runner with no bound account gets no check, and an asked-for check names the missing account", async () => {
  const f = await fixture();
  const runnerId = await f.runner("active", f.now(), []);
  await f.health.refresh();
  expect(await f.checks()).toEqual([]);
  expect(await f.health.signedIn(runnerId, "codex", new AbortController().signal, 5)).toBe(false);
  for (const body of [
    { type: "login_check", agent: "codex" },
    { type: "probe", profile: { agent: "codex", model: null } },
  ]) {
    const response = await f.health.browser(
      new Request(`https://paws.example.invalid/api/runners/${runnerId}/health`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      f.owner,
    );
    expect(response!.status).toBe(409);
    expect(await response!.json()).toEqual({
      error:
        "No signed-in codex account on Runner active. Sign one in under Settings › Agent accounts.",
    });
  }
  expect(await f.db.run((q) => q.all(q.orm.select().from(q.t.runnerCommand)))).toEqual([]);
});

test("every check and probe carries the agent account bound on the runner", async () => {
  const f = await fixture();
  const runnerId = await f.runner("active", f.now(), ["codex"]);
  const [binding] = await listAgentBindings(f.db, f.owner.workspaceId);
  const account = { accountId: binding!.accountId, bindingId: binding!.id };
  await f.health.refresh();
  expect((await f.checks()).map((check) => [check.agent, check.account])).toEqual([
    ["codex", account],
  ]);
  await f.health.request(f.owner, runnerId, {
    type: "probe",
    profile: { agent: "codex", model: null },
  });
  const probes = await f.db.run((q) =>
    q.all(
      q.orm
        .select({ envelope: q.t.runnerCommand.envelope })
        .from(q.t.runnerCommand)
        .where(eq(q.t.runnerCommand.kind, "probe")),
    ),
  );
  expect(
    probes.map(
      ({ envelope }) =>
        JSON.parse(Buffer.from((envelope as { payload: string }).payload, "base64url").toString())
          .account,
    ),
  ).toEqual([account]);
});

test("checks rotate across an agent's enabled accounts on the runner before a disabled one", async () => {
  const f = await fixture();
  const runnerId = await f.runner("active", f.now(), ["codex"]);
  const [first] = await listAgentBindings(f.db, f.owner.workspaceId);
  for (const label of ["second", "third"]) {
    const account = await createAgentAccount(f.db, {
      workspaceId: f.owner.workspaceId,
      ownerUserId: f.owner.userId,
      agent: "codex",
      label,
      now: f.now(),
    });
    await bindAgentAccount(f.db, {
      workspaceId: f.owner.workspaceId,
      userId: f.owner.userId,
      accountId: account.id,
      runnerId,
      now: f.now(),
    });
  }
  const bindings = (await listAgentBindings(f.db, f.owner.workspaceId)).filter(
    (binding) => binding.runnerId === runnerId,
  );
  await recordRunnerAccountCapability(
    f.db,
    runnerId,
    { protocol: 1, bindings: bindings.map((b) => ({ bindingId: b.id, agent: b.agent })) },
    f.now(),
  );
  await setAgentAccountEnabled(f.db, {
    workspaceId: f.owner.workspaceId,
    accountId: first!.accountId,
    enabled: false,
    now: f.now(),
  });
  const picked: string[] = [];
  for (let round = 0; round < 2; round += 1) {
    await f.seen(runnerId);
    await f.health.refresh();
    const check = (await f.checks(runnerId)).at(-1)!;
    picked.push(check.account!.bindingId);
    await f.answer(check);
    f.advance(31 * 60_000);
  }
  expect(new Set(picked).size).toBe(2);
  expect(picked).not.toContain(first!.id);
  const paused = bindings.find((binding) => binding.id === picked[0])!;
  await seed(f.db, (q) =>
    q.orm.insert(q.t.agentAccountCredential).values({
      accountId: paused.accountId,
      agent: "codex",
      version: 1,
      updatedAt: f.now(),
      ciphertext: "test",
      refreshLease: { id: "lease", runnerId, commandId: "old", version: 1, expiresAt: f.now() - 1 },
    }),
  );
  await f.seen(runnerId);
  await f.health.refresh();
  const checks = await f.checks(runnerId);
  expect(checks).toHaveLength(3);
  expect(checks.at(-1)?.account?.bindingId).toBe(picked[1]);
});
