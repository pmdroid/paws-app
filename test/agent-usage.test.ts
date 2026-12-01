import { afterEach, expect, test } from "bun:test";
import { asc, eq } from "drizzle-orm";
import type { Db } from "../src/db";
import type { RunnerCommand, RunnerResult } from "../src/runner-protocol";
import { createRunnerResults } from "../src/runner-results";
import type { RunnerWork } from "../src/runner-work";
import {
  describePglite,
  insertWorkItem,
  withoutForeignKeys,
  type PgliteTestDb,
} from "./pglite-fixtures";

const open: PgliteTestDb[] = [];
afterEach(async () => {
  for (const handle of open.splice(0)) await handle.close();
});

const repository = {
  owner: "fixture",
  repo: "repository",
  remoteUrl: "https://github.com/fixture/repository.git",
  baseSha: "a".repeat(40),
};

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
        .set({ ownerUserId: "member", linearProjectId: "project", linearProjectName: "Costs" })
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
  let clock = 1_000;
  const results = createRunnerResults({ store: db, work, now: () => (clock += 1_000) });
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
  return { db, submit };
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
      sessionId: "session",
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120,
      thoughtTokens: null,
      costMicros: 100_000,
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
      [100, 20, 120, 100_000, true],
      [150, 30, 180, 150_000, true],
      [40, 10, 50, 50_000, true],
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
});
