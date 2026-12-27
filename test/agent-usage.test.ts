import { afterEach, expect, mock, test } from "bun:test";
import { asc, eq } from "drizzle-orm";
import {
  itemAgentSpendSteps,
  listModelPricesSteps,
  listItemAgentUsageSteps,
  postgresDb,
  recordAgentUsageSteps,
  saveProviderUsageSteps,
  type Db,
} from "../src/db";
import type { MetricsRecorder } from "../src/metrics";
import type { RunnerCommand, RunnerResult } from "../src/runner-protocol";
import { createRunnerResults } from "../src/runner-results";
import type { RunnerWork } from "../src/runner-work";
import {
  describePglite,
  insertWorkItem,
  seed,
  withoutForeignKeys,
  type PgliteTestDb,
} from "./pglite-fixtures";

const open: PgliteTestDb[] = [];
afterEach(async () => {
  for (const handle of open.splice(0)) await handle.close();
});

const repository = { id: "fixture/repository", baseSha: "a".repeat(40) };

function runCommand(generation: number): RunnerCommand {
  return {
    type: "run",
    id: `command-${generation}`,
    runnerId: "runner",
    workspaceId: "workspace",
    issuedAt: 0,
    expiresAt: 1,
    runId: "run",
    itemId: "item",
    generation,
    repository,
    profile: { agent: "claude", model: "profile-model" },
    prompt: "Usage fixture",
    account: { accountId: "account", bindingId: "binding" },
  };
}

async function fixture(connect: () => Promise<PgliteTestDb>) {
  const handle = await connect();
  open.push(handle);
  const db = handle.db;
  await withoutForeignKeys(db);
  await insertWorkItem(db, "item");
  await db.run(function* (q) {
    yield* q.exec(
      q.orm
        .update(q.t.workItem)
        .set({ ownerUserId: "member", projectId: "project", projectName: "Costs" })
        .where(eq(q.t.workItem.id, "item")),
    );
  });
  let command = runCommand(1);
  const work = {
    *authorizeSteps() {
      yield* [];
      return { command, branch: "paws/item" };
    },
  } as unknown as RunnerWork;
  const incrementUsage = mock<MetricsRecorder["incrementCounter"]>(() => undefined);
  const results = createRunnerResults({ store: db, work, now: () => 1_000, incrementUsage });
  function submit(next: RunnerCommand, extra: Partial<RunnerResult> = {}) {
    command = next;
    const generation = "generation" in next ? next.generation : 1;
    return results.submit({
      runnerId: "runner",
      runId: "run",
      generation,
      token: "token",
      result: {
        executionId: "01K00000000000000000000000",
        commandId: next.id,
        role: "implementer",
        stopReason: "end_turn",
        timedOut: false,
        cancelled: false,
        authRequired: false,
        agentExited: true,
        ...("account" in next && next.account ? { account: next.account } : {}),
        ...extra,
      },
    });
  }
  return { db, submit, incrementUsage };
}

function usageRows(db: Db) {
  return db.run((q) =>
    q.all(q.orm.select().from(q.t.agentUsage).orderBy(asc(q.t.agentUsage.generation))),
  );
}

const usage = (input: number, output: number, total: number, amount: number) => ({
  usage: {
    tokens: { input, output, total },
    cost: { amount, currency: "USD" },
    sessionId: "session",
  },
});

describePglite((connect) => {
  test("an OpenRouter alias cannot borrow a native price or turn a missing charge into zero", async () => {
    const { db, submit } = await fixture(connect);
    await seed(db, (q) =>
      q.orm.insert(q.t.modelPrice).values({
        workspaceId: "workspace",
        agent: "claude",
        model: "opus",
        inputMicros: 1_000_000,
        cachedReadMicros: 0,
        outputMicros: 0,
      }),
    );
    const tokens = { input: 32, output: 0, total: 32 };
    for (const [index, provider] of ["openrouter", "OpenRouter", "anthropic"].entries()) {
      const identity = { session: "s" + index, model: "opus", provider };
      const cost = index === 0 ? { amount: 0, currency: "USD" } : undefined;
      await submit(runCommand(index + 1), { identity, usage: { tokens, cost } });
    }
    const rows = await db.run((q) => listItemAgentUsageSteps(q, ["item"]));
    const turn = (id: number) => rows.find((row) => row.commandId === "command-" + id);
    expect(turn(1)).toMatchObject({ costMicros: 0, estimateMicros: null, estimable: false });
    expect(turn(2)).toMatchObject({ costMicros: null, estimateMicros: null, estimable: false });
    expect(turn(3)).toMatchObject({ costMicros: null, estimateMicros: 32, estimable: true });
  });

  test("metrics count positive session deltas once per turn", async () => {
    const { submit, incrementUsage } = await fixture(connect);
    const first = {
      usage: {
        sessionId: "session",
        tokens: {
          input: 1_000,
          output: 20,
          total: 1_020,
          thought: 5,
          cachedRead: 200,
          cachedWrite: 100,
        },
        cost: { amount: 0.1, currency: "USD" },
      },
    };
    const second = usage(1_500, 20, 1_520, 0.15);
    await submit(runCommand(1), first);
    await submit(runCommand(2), second);
    await submit(runCommand(2), second);
    await submit(runCommand(3), { usage: { sessionId: "session" } });
    await submit(runCommand(4), {
      usage: { sessionId: "session", tokens: { input: 50, output: 0, total: 50 } },
    });
    const labels = { agent: "claude", model: "profile-model" };
    expect(incrementUsage.mock.calls).toEqual([
      ["agent.tokens", { ...labels, kind: "input" }, 1_000],
      ["agent.tokens", { ...labels, kind: "output" }, 20],
      ["agent.tokens", { ...labels, kind: "thought" }, 5],
      ["agent.tokens", { ...labels, kind: "cached_read" }, 200],
      ["agent.tokens", { ...labels, kind: "cached_write" }, 100],
      ["agent.cost_micros", labels, 100_000],
      ["agent.tokens", { ...labels, kind: "input" }, 500],
      ["agent.cost_micros", labels, 50_000],
      ["agent.tokens", { ...labels, kind: "input" }, 50],
    ]);
  });

  test("turn billing uses account auth, extra usage, and the applicable limit reading", async () => {
    const { db, submit } = await fixture(connect);
    const account = { id: "account", workspaceId: "workspace", agent: "claude" };
    await seed(db, (q) =>
      q.orm
        .insert(q.t.agentAccount)
        .values({ ...account, label: "Billing", createdAt: 0, updatedAt: 0 }),
    );
    const setBilling = (auth: "api_key" | "subscription", extraUsage: number) =>
      seed(db, (q) =>
        q.orm
          .update(q.t.agentAccount)
          .set({ auth, extraUsage })
          .where(eq(q.t.agentAccount.id, account.id)),
      );
    const spent = { window: "weekly", usedPercent: 100, resetsAt: null };
    const available = { window: "5-hour", usedPercent: 99, resetsAt: null };
    const saveLimits = (limits: NonNullable<RunnerResult["agentLimits"]>, observedAt: number) =>
      db.transaction((q) => saveProviderUsageSteps(q, account, limits, observedAt));
    await submit(runCommand(1), { agentLimits: [spent] });
    await setBilling("api_key", 1);
    await submit(runCommand(2), { agentLimits: [spent] });
    await setBilling("subscription", 0);
    await submit(runCommand(3), { agentLimits: [spent] });
    await setBilling("subscription", 1);
    await saveLimits([available], 900);
    await submit(runCommand(4), { agentLimits: [available, spent] });
    await submit(runCommand(5));
    await saveLimits([spent], 901);
    await submit(runCommand(6), { agentLimits: [available] });
    await submit(runCommand(7));
    await saveLimits([spent], 1_001);
    await submit(runCommand(8));

    expect((await usageRows(db)).map((row) => row.billing)).toEqual([
      null,
      "pay_per_use",
      "included",
      "extra_usage",
      "included",
      "included",
      "extra_usage",
      "included",
    ]);
  });

  test("each turn stores its usage as the change since the session's previous report", async () => {
    const { db, submit } = await fixture(connect);

    expect(
      await submit(runCommand(1), {
        ...usage(100, 20, 120, 0.1),
        identity: { session: "session", model: "reported-model", provider: "anthropic" },
      }),
    ).toEqual({ duplicate: false });
    await submit(runCommand(2), usage(250, 50, 300, 0.25));
    expect(await submit(runCommand(2), usage(250, 50, 300, 0.25))).toEqual({ duplicate: true });
    await submit(runCommand(3), usage(40, 10, 50, 0.05));
    await submit(runCommand(4));

    const rows = await usageRows(db);
    expect(rows).toHaveLength(4);
    expect(rows[0]).toMatchObject({
      runId: "run",
      generation: 1,
      commandId: "command-1",
      itemId: "item",
      workspaceId: "workspace",
      ownerUserId: "member",
      linearProjectId: "project",
      linearProjectName: "Costs",
      repository: "fixture/repository",
      agent: "claude",
      model: "reported-model",
      accountId: "account",
      billing: null,
      sessionId: "session",
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120,
      thoughtTokens: null,
      costMicros: 100_000n,
      currency: "USD",
      reported: true,
    });
    const deltas = rows.map((row) => [
      row.inputTokens,
      row.outputTokens,
      row.totalTokens,
      row.costMicros,
      row.reported,
    ]);
    expect(deltas).toEqual([
      [100, 20, 120, 100_000n, true],
      [150, 30, 180, 150_000n, true],
      [40, 10, 50, 50_000n, true],
      [null, null, null, null, false],
    ]);
    expect(rows[1]).toMatchObject({ model: "profile-model", cumTotalTokens: 300 });
    expect(rows[3]).toMatchObject({ sessionId: null, currency: null, cumTotalTokens: null });
  });

  test("probe and sign-in check results and invalid usage store no row", async () => {
    const { db, submit } = await fixture(connect);
    const common = { runnerId: "runner", workspaceId: "workspace", issuedAt: 0, expiresAt: 1 };

    await expect(
      submit({
        ...common,
        id: "probe",
        type: "probe",
        profile: { agent: "claude", model: null },
      }),
    ).rejects.toThrow();
    await expect(
      submit({ ...common, id: "check", type: "login_check", agent: "claude" }),
    ).rejects.toThrow();
    const valid = usage(1, 1, 2, 0.01).usage;
    for (const invalid of [
      { ...valid, extra: 1 },
      { ...valid, tokens: { ...valid.tokens, unknown: 1 } },
      { ...valid, tokens: { ...valid.tokens, output: -1 } },
      { ...valid, cost: { amount: 0.01, currency: "usd" } },
      { ...valid, cost: { amount: -0.01, currency: "USD" } },
    ])
      await expect(
        submit(runCommand(1), { usage: invalid } as unknown as Partial<RunnerResult>),
      ).rejects.toThrow();

    expect(await usageRows(db)).toEqual([]);
    await submit(runCommand(1), { usage: valid });
    expect(await usageRows(db)).toHaveLength(1);
  });

  test("usage recorded for a review command is marked as review", async () => {
    const { db, submit } = await fixture(connect);
    await submit(runCommand(1), usage(10, 1, 11, 0.01));
    await submit({ ...runCommand(2), type: "review" } as RunnerCommand, {
      role: "reviewer",
      ...usage(20, 2, 22, 0.02),
    });

    const rows = await usageRows(db);
    expect(rows.map((row) => [row.commandId, row.review])).toEqual([
      ["command-1", false],
      ["command-2", true],
    ]);
  });

  test("a plugin agent's turn is counted and listed under its own name", async () => {
    const { db } = await fixture(connect);
    const store = postgresDb(db.orm, () => new Map([["sample-agent", "Sample agent"]]));
    await store.run((q) =>
      recordAgentUsageSteps(q, () => undefined, {
        runId: "run",
        generation: 1,
        commandId: "sample",
        itemId: "item",
        workspaceId: "workspace",
        repository: null,
        agent: "sample-agent",
        model: "sample",
        accountId: null,
        observedAt: 1_000,
        usage: { tokens: { input: 10, output: 5 }, cost: { amount: 0.2, currency: "USD" } },
      }),
    );
    expect(await usageRows(db)).toMatchObject([{ agent: "sample-agent", inputTokens: 10 }]);
    expect(await store.run((q) => itemAgentSpendSteps(q, "item"))).toMatchObject({
      micros: 200_000,
    });
    const { seenModels } = await store.run((q) => listModelPricesSteps(q, "workspace"));
    expect<object[]>(seenModels).toEqual([
      { agent: "sample-agent", model: "sample", agentLabel: "Sample agent" },
    ]);
  });

  test("item agent spend adds runs and agents, counts a null cost as 0 and skips reviews", async () => {
    const { db } = await fixture(connect);
    const turns = [
      { runId: "run-a", commandId: "a1", agent: "claude", amount: 0.1 },
      { runId: "run-a", commandId: "a2", agent: "claude", amount: 0.05 },
      { runId: "run-b", commandId: "b1", agent: "codex", amount: 0.25 },
      { runId: "run-b", commandId: "b2", agent: "codex", amount: null },
      { runId: "run-c", commandId: "c1", agent: "claude", amount: 1, review: true },
      { runId: "run-d", commandId: "d1", agent: "claude", amount: 2, itemId: "other" },
    ];
    await db.run(function* (q) {
      for (const turn of turns)
        yield* recordAgentUsageSteps(q, () => undefined, {
          runId: turn.runId,
          generation: 1,
          commandId: turn.commandId,
          itemId: turn.itemId ?? "item",
          workspaceId: "workspace",
          repository: null,
          agent: turn.agent,
          model: null,
          accountId: null,
          observedAt: 1_000,
          ...(turn.review ? { review: true } : {}),
          usage: turn.amount === null ? {} : { cost: { amount: turn.amount, currency: "USD" } },
        });
    });

    expect(await db.run((q) => itemAgentSpendSteps(q, "item"))).toEqual({
      micros: 400_000,
      runs: 2,
    });
    expect(await db.run((q) => itemAgentSpendSteps(q, "none"))).toEqual({ micros: 0, runs: 0 });
  });
});
