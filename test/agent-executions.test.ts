import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { askWorkSteps, listAgentBindings } from "../src/db";
import type { RunnerAsk } from "../src/executions";
import { RunnerResultSchema, type RunnerCommand } from "../src/runner-protocol";
import { BASE, HEAD, workExecutionFixture } from "./work-execution-fixture";

type Fixture = Awaited<ReturnType<typeof workExecutionFixture>>;
type Review = Extract<RunnerCommand, { type: "review" }>;
const open: Fixture[] = [];

afterEach(async () => {
  for (const f of open.splice(0)) await f.close();
});

async function fixture(agent: string | null = "claude") {
  const f = await workExecutionFixture();
  open.push(f);
  if (agent) await f.addAgent(agent);
  return f;
}

function ask(f: Fixture, turn?: RunnerAsk["turn"]) {
  const command: RunnerAsk["command"] = {
    ...{ type: "review", profile: { agent: "claude", model: "model" }, prompt: "Review it." },
    repository: { baseSha: HEAD, mainSha: BASE },
  };
  const input: RunnerAsk = { command, ...(turn ? { turn } : {}) };
  return f.db.transaction((q) =>
    askWorkSteps(
      q,
      {
        ...{ itemId: f.item.id, purpose: "review", base: BASE, head: HEAD, policyDigest: "p" },
        ...{ key: `review:${f.item.id}:claude:h:1`, input, allowedBy: null, limitMs: 60_000 },
      },
      f.clock.now(),
    ),
  );
}

async function sent(f: Fixture, turn?: RunnerAsk["turn"]) {
  const id = await ask(f, turn);
  await f.main.pass();
  const row = await f.workOf(id);
  const command = (await f.commands(row?.runnerId)).find((c) => c.id === row?.commandId) as Review;
  return { id, command };
}

async function answer(f: Fixture, command: Review, more: Record<string, unknown>) {
  await f.main.work.acknowledge(command.runnerId, command.id);
  const { token } = await f.main.work.issueGrant({
    ...{ runnerId: command.runnerId, runId: command.runId, commandId: command.id, generation: 1 },
  });
  await f.main.results.submit({
    ...{ runnerId: command.runnerId, runId: command.runId, generation: 1, token },
    result: RunnerResultSchema.parse({
      ...{ executionId: "01KD0000000000000000000000", commandId: command.id, role: "reviewer" },
      ...{ stopReason: "end_turn", timedOut: false, cancelled: false, authRequired: false },
      ...{ agentExited: true, account: command.account },
      ...more,
    }),
  });
}

const usage = (f: Fixture, commandId: string) =>
  f.db.run((q) =>
    q.one(
      q.orm
        .select()
        .from(q.t.runnerExecutionUsage)
        .where(eq(q.t.runnerExecutionUsage.commandId, commandId)),
    ),
  );

test("a reviewer's turn gets an account and its model, and its answer settles both", async () => {
  const f = await fixture();
  const [binding] = await listAgentBindings(f.db, f.workspaceId);
  const { id, command } = await sent(f);
  expect(command).toMatchObject({
    ...{ type: "review", profile: { agent: "claude", model: "model" } },
    account: { accountId: binding!.accountId, bindingId: binding!.id },
  });
  expect(await usage(f, command.id)).toMatchObject({ role: "reviewer", endedAt: null });
  await answer(f, command, { reviewText: "Fine." });
  expect((await f.read(id)).state).toBe("done");
  expect(await usage(f, command.id)).toMatchObject({ outcome: "success", outputBytes: 5 });
});

test("an account that is signed out gets no further turn of this work", async () => {
  const f = await fixture();
  const [binding] = await listAgentBindings(f.db, f.workspaceId);
  const first = await sent(f);
  const signedOut = { stopReason: "error", authRequired: true, errorMessage: "Sign in again" };
  await answer(f, first.command, signedOut);
  expect(await f.read(first.id)).toMatchObject({ state: "failed", reason: "Sign in again" });
  expect(await usage(f, first.command.id)).toMatchObject({ outcome: "auth_required" });
  const next = await ask(f, {
    exclude: [binding!.id],
    after: { execution: first.id, reason: "Sign in again" },
  });
  expect(await f.main.pass()).toBe(next);
  const waits = await f.read(next);
  expect(waits).toMatchObject({ number: 2, errors: 0, dispatchId: null });
  expect(waits.state).not.toBe("away");
});

test("a turn that no runner can take is never sent", async () => {
  const f = await fixture(null);
  const id = await ask(f);
  await f.main.pass();
  expect(await f.read(id)).toMatchObject({ dispatchId: null });
  expect(await f.commands()).toEqual([]);
});
