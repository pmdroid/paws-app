import { afterEach, expect, test } from "bun:test";
import { asc, eq } from "drizzle-orm";
import { CloseoutWaiting, JOB_KIND } from "../src/core";
import {
  bindAgentAccount,
  bindingAccountHealthSteps,
  claimNextJobSteps,
  createAgentAccount,
  enqueueJob,
  EXECUTION_ENDED_QUEUE,
  EXECUTION_EVENT_QUEUE,
  getItemCandidate,
  getJob,
  JobLoop,
  listOpenQuestions,
  listWaitsSteps,
  parkCloseoutSteps,
  recordItemCandidate,
  storedRunnerAnswerSteps,
  wakeWaitingJobSteps,
  type Execution,
} from "../src/db";
import { readRefusedTool, readRunnerCommand, registerExecutionEvents } from "../src/executions";
import { sweepLiveness } from "../src/liveness";
import { createAcpReviewer } from "../src/loop";
import { reviewTurns } from "../src/loop/review-commands";
import { RunnerResultSchema, type RunnerCommand, type RunnerEvent } from "../src/runner-protocol";
import { bindFixtureAccounts, offerFixtureModels, seed, seedCredential } from "./pglite-fixtures";
import { BASE, HEAD, NEXT_HEAD, workExecutionFixture } from "./work-execution-fixture";

type Fixture = Awaited<ReturnType<typeof workExecutionFixture>>;
type Review = Extract<RunnerCommand, { type: "review" }>;
type Look = { waits: readonly string[] } | { failed: string } | { found: string[] };
type Asked = {
  head?: string;
  round?: number;
  itemId?: string;
  policyDigest?: string;
  effort?: string;
};

const open: Fixture[] = [];
const finding = {
  ...{ severity: "P1", location: "src/a.ts", explanation: "It leaks.", evidence: "Line 3." },
} as const;
const LEASE_MS = 30_000;

afterEach(async () => {
  for (const f of open.splice(0)) await f.close();
});

async function fixture() {
  const f = await workExecutionFixture();
  open.push(f);
  await f.addAgent("claude");
  return f;
}

/* Why: One control plane with its own Closeout. Two of them share the database and nothing else. */
function plane(f: Fixture, name: string) {
  const runs = f.plane(name);
  const claim = (queue: string) =>
    f.db.run((q) =>
      claimNextJobSteps(q, {
        ...{ now: f.clock.now(), queues: [queue], leaseMs: LEASE_MS, workerId: name },
      }),
    );
  const turns = ({ head = HEAD }: Asked) =>
    reviewTurns(
      {
        store: f.db,
        now: () => f.clock.now(),
        async assertCurrent() {},
        async ready() {},
        equipment: async () => ({}),
        read: (at) => readRunnerCommand(f.db, runs, at),
        refusedTool: (execution) => readRefusedTool(f.db, runs.work, execution),
      },
      { itemId: f.item.id, branch: "paws/item", base: BASE, head, checkoutExclusions: [] },
    );
  async function look(asked: Asked = {}): Promise<Look> {
    const { head = HEAD, round = 1, itemId = "review", policyDigest = "p", effort } = asked;
    const reviewer = createAcpReviewer({
      ...{ pawsRoot: f.root, launch: () => ({}), reviewTurns: turns(asked) },
      profiles: async () => ({
        implementer: { agent: "codex", model: null },
        reviewer: { agent: "claude", model: "model", ...(effort ? { effort } : {}) },
      }),
    });
    try {
      const { findings } = await reviewer.review({
        ...{ worktree: f.root, taskId: "task", itemId, base: BASE, head, policyDigest, round },
        candidate: { session: "s", model: "m", provider: "p" },
      });
      return { found: findings.map(({ explanation }) => explanation) };
    } catch (error) {
      if (error instanceof CloseoutWaiting) return { waits: error.executions };
      return { failed: (error as Error).message };
    }
  }
  return {
    ...runs,
    look,
    turns,
    /* Why: The turn of Closeout's own job. It ends when a review isn't there yet. */
    async closeout(asked?: Asked, dies = false): Promise<Look | null> {
      const job = await claim(JOB_KIND.reverify);
      if (!job) return null;
      const came = await look(asked);
      if ("waits" in came && !dies)
        await f.db.transaction((q) =>
          parkCloseoutSteps(
            q,
            job,
            { itemId: f.item.id, executions: came.waits, runId: f.run.id },
            f.clock.now(),
          ),
        );
      return came;
    },
    async wake() {
      const job = await claim(EXECUTION_ENDED_QUEUE);
      const { execution } = job!.payload as { execution: string };
      return f.db.transaction((q) => wakeWaitingJobSteps(q, execution, f.clock.now()));
    },
    async sent(): Promise<Review> {
      const id = (await runs.pass())!;
      const row = await f.workOf(id);
      const command = (await f.commands(row?.runnerId)).find((c) => c.id === row?.commandId);
      if (command?.type !== "review")
        throw new Error(`No review was sent: ${JSON.stringify(await f.read(id))}`);
      return command;
    },
    async grant({ runnerId, runId, generation, id: commandId }: Review) {
      await runs.work.acknowledge(runnerId, commandId);
      const at = { runnerId, runId, generation };
      return { ...at, token: (await runs.work.issueGrant({ ...at, commandId })).token };
    },
    async answer(command: Review, more: Record<string, unknown> = {}) {
      await runs.results.submit({
        ...(await this.grant(command)),
        result: RunnerResultSchema.parse({
          ...{ executionId: "01KD0000000000000000000000", commandId: command.id, role: "reviewer" },
          ...{ stopReason: "end_turn", timedOut: false, cancelled: false, authRequired: false },
          ...{ agentExited: true, account: command.account, reviewText: "[]" },
          identity: { session: "reviewer", model: "model", provider: "fixture" },
          tokens: 1200,
          ...more,
        }),
      });
    },
  };
}

const ask = (f: Fixture) =>
  enqueueJob(f.db, {
    queue: JOB_KIND.reverify,
    payload: { itemId: f.item.id },
    now: f.clock.now(),
  });

const reviews = (f: Fixture) =>
  f.db.run((q) =>
    q.all(
      q.orm
        .select({ state: q.t.execution.state, input: q.t.execution.input, id: q.t.execution.id })
        .from(q.t.execution)
        .innerJoin(q.t.workExecution, eq(q.t.workExecution.executionId, q.t.execution.id))
        .where(eq(q.t.workExecution.purpose, "review"))
        .orderBy(asc(q.t.execution.createdAt), asc(q.t.execution.number)),
    ),
  );

const costs = (f: Fixture) => f.db.run((q) => q.all(q.orm.select().from(q.t.agentUsage)));
const FINDINGS = { reviewText: JSON.stringify([finding]) };

const points = ["asked", "parked", "sent", "answered", "woken", "evaluated"] as const;
for (const point of points)
  test(`Paws restarts after a review was ${point}, and it ran once`, async () => {
    const f = await fixture();
    let at = plane(f, "one");
    const reached = (now: (typeof points)[number]) => {
      if (now === point) at = plane(f, "two");
    };
    await ask(f);
    const first = (await at.closeout({}, point === "asked")) as { waits: string[] };
    expect(first.waits).toHaveLength(1);
    if (point === "asked") {
      f.clock.advance(LEASE_MS + 1);
      reached("asked");
      expect(await at.closeout()).toEqual(first);
    }
    reached("parked");
    const command = await at.sent();
    for (const session of ["resumeSessionId", "restoreSession"])
      expect(command).not.toHaveProperty(session);
    reached("sent");
    expect(await at.closeout()).toBeNull();
    await at.answer(command, FINDINGS);
    reached("answered");
    expect(await at.wake()).toBe(true);
    reached("woken");
    expect(await at.closeout()).toEqual({ found: ["It leaks."] });
    if (point === "evaluated") {
      f.clock.advance(LEASE_MS + 1);
      reached("evaluated");
      expect(await at.closeout()).toEqual({ found: ["It leaks."] });
    }
    expect(await reviews(f)).toMatchObject([{ id: first.waits[0], state: "done" }]);
    expect(await at.pass()).toBeNull();
    expect(await costs(f)).toMatchObject([{ commandId: command.id }]);
  });

test("an answer that comes before Closeout ends its job wakes it at once", async () => {
  const f = await fixture();
  const at = plane(f, "one");
  await ask(f);
  const job = (await f.db.run((q) =>
    claimNextJobSteps(q, {
      ...{ now: f.clock.now(), queues: [JOB_KIND.reverify], leaseMs: LEASE_MS, workerId: "one" },
    }),
  ))!;
  const { waits } = (await at.look()) as { waits: string[] };
  await at.answer(await at.sent());
  expect(await at.wake()).toBe(false);
  await f.db.transaction((q) =>
    parkCloseoutSteps(
      q,
      job,
      { itemId: f.item.id, executions: waits, runId: f.run.id },
      f.clock.now(),
    ),
  );
  expect(await at.closeout()).toEqual({ found: [] });
});

test("one of two reviews fails, and the other keeps its answer", async () => {
  const f = await fixture();
  const at = plane(f, "one");
  const security = { itemId: "security" };
  expect(await at.look()).toMatchObject({ waits: [expect.any(String)] });
  f.clock.advance(1);
  expect(await at.look(security)).toMatchObject({ waits: [expect.any(String)] });
  await at.answer(await at.sent(), FINDINGS);
  for (const wait of [0, 10_000, 40_000]) {
    f.clock.advance(wait);
    await at.answer(await at.sent(), { stopReason: "error", errorMessage: "It crashed" });
    if (wait < 40_000)
      expect(await at.look(security)).toMatchObject({ waits: [expect.any(String)] });
  }
  expect(await at.look(security)).toEqual({ failed: "It crashed" });
  expect(await at.look()).toEqual({ found: ["It leaks."] });
  const all = await reviews(f);
  expect(all.map(({ state }) => state)).toEqual(["done", "failed", "failed", "failed"]);
  expect(all[2]!.input).toMatchObject({
    turn: { after: { execution: all[1]!.id, reason: "It crashed", tries: 1 } },
  });
});

test("a review that was cut short runs again and passes", async () => {
  const f = await fixture();
  const at = plane(f, "one");
  await at.look();
  await at.answer(await at.sent(), { stopReason: "cancelled", cancelled: true });
  const { waits } = (await at.look()) as { waits: string[] };
  expect(await at.pass()).toBe(waits[0]!);
  expect(await f.read(waits[0]!)).toMatchObject({ dispatchId: null, errors: 0 });
  f.clock.advance(10_000);
  await at.answer(await at.sent());
  expect(await at.look()).toEqual({ found: [] });
  expect(await costs(f)).toHaveLength(2);
});

test("a reviewer that stops after a refused tool call names the tool", async () => {
  const f = await fixture();
  const at = plane(f, "one");
  await at.look();
  for (const wait of [0, 10_000, 40_000]) {
    f.clock.advance(wait);
    const command = await at.sent();
    await at.work.event({
      ...(await at.grant(command)),
      sequence: 1,
      event: {
        type: "permission",
        permission: {
          ...{ toolCallId: "find", decision: "deny", reason: "path is outside the worktree" },
          ...{ title: "find /", kind: "execute", name: "run_terminal_command" },
        },
      } as RunnerEvent,
    });
    await at.answer(command, { stopReason: "cancelled", cancelled: true });
    if (wait < 40_000) await at.look();
  }
  expect(await at.look()).toEqual({
    failed:
      "The reviewer stopped after Paws refused its tool call `run_terminal_command` (path is outside the worktree), so the change was not reviewed.",
  });
});

test("a new commit stops the review of the old one, and its answer never counts", async () => {
  const f = await fixture();
  const at = plane(f, "one");
  await at.look();
  const old = await at.sent();
  await recordItemCandidate(f.db, {
    ...{ itemId: f.item.id, sha: NEXT_HEAD, branch: "paws/item", recordedAt: f.clock.now() },
  });
  f.clock.advance(1);
  expect(await at.look({ head: NEXT_HEAD })).toMatchObject({ waits: [expect.any(String)] });
  const [before] = await reviews(f);
  expect(before!.state).toBe("cancelled");
  await at.answer(old, FINDINGS).catch((error: Error) => expect(error.name).toContain("Fenced"));
  expect((await f.read(before!.id)).state).toBe("cancelled");
  expect(await at.look({ head: NEXT_HEAD })).toMatchObject({ waits: [expect.any(String)] });
});

test("a late look at an older commit doesn't bring it back over the newer one", async () => {
  const f = await fixture();
  const at = plane(f, "one");
  await at.look();
  await at.answer(await at.sent());
  const newer = { itemId: f.item.id, sha: NEXT_HEAD, branch: "paws/item" };
  await recordItemCandidate(f.db, { ...newer, recordedAt: f.clock.now() });
  expect(await at.look()).toEqual({ failed: "The candidate moved while its checks ran." });
  expect(await getItemCandidate(f.db, f.item.id)).toMatchObject(newer);
});

test("a usage limit moves the review to another account and is no error of it", async () => {
  const f = await fixture();
  const at = plane(f, "one");
  await at.look();
  const first = await at.sent();
  await secondAccount(f);
  await at.answer(first, {
    stopReason: "error",
    errorMessage: "You've hit your usage limit. Try again at Nov 11th, 2030 6:35 AM.",
  });
  const { waits } = (await at.look()) as { waits: string[] };
  const next = await at.sent();
  expect(next.account?.bindingId).not.toBe(first.account?.bindingId);
  const [limited] = await reviews(f);
  expect(((await f.read(waits[0]!)) as Execution).input).toMatchObject({
    turn: { after: { execution: limited!.id, tries: 0 } },
  });
  await at.answer(next);
  expect(await at.look()).toEqual({ found: [] });
  expect((await costs(f)).map(({ commandId }) => commandId).toSorted()).toEqual(
    [first.id, next.id].toSorted(),
  );
});

test("a review waits for the reset of the only account, and nobody is asked about a runner", async () => {
  const f = await fixture();
  const at = plane(f, "one");
  await at.look();
  await at.answer(await at.sent(), {
    stopReason: "error",
    errorMessage: "You've hit your usage limit. Try again at Nov 11th, 2030 6:35 AM.",
  });
  await at.look();
  await at.pass();
  const waits = await f.db.run((q) => listWaitsSteps(q, [f.item.id]));
  expect(waits).toMatchObject([{ reason: "quota_cooldown", atDeadline: "retry" }]);
  expect(waits[0]!.deadlineAt).toBeGreaterThan(f.clock.now() + 60 * 60_000);
  f.clock.advance(60 * 60_000);
  await sweepLiveness(f.db, f.clock.now());
  expect(await listOpenQuestions(f.db)).toEqual([]);
  f.clock.advance(waits[0]!.deadlineAt! - f.clock.now());
  const seen = { lastSeenAt: f.clock.now() };
  await seed(f.db, (q) => q.orm.update(q.t.runner).set(seen));
  await at.sent();
  expect(await f.db.run((q) => listWaitsSteps(q, [f.item.id]))).toEqual([]);
});

test("a review whose agent says it is signed out moves to another account", async () => {
  const f = await fixture();
  const at = plane(f, "one");
  await at.look();
  const first = await at.sent();
  await secondAccount(f);
  await at.answer(first, {
    stopReason: "error",
    errorMessage: "claude -p exited 1: Not logged in · Please run /login",
  });
  expect(await at.look()).toMatchObject({ waits: [expect.any(String)] });
  f.clock.advance(10_000);
  const next = await at.sent();
  expect(next.account?.bindingId).not.toBe(first.account?.bindingId);
  const health = await f.db.run((q) => bindingAccountHealthSteps(q, first.account!.bindingId!));
  expect(health.map(({ state }) => state)).toContain("auth_required");
});

test("a review command carries the brief and earlier findings", async () => {
  const f = await fixture();
  const at = plane(f, "one");
  const earlier = [
    {
      ...{ location: "app.txt:1", explanation: "wrong constant", head: "c".repeat(40) },
      ...({ severity: "P1", status: "open" } as const),
    },
  ];
  const request = {
    ...{ worktree: f.root, taskId: "task", itemId: "review", base: BASE, head: HEAD, round: 1 },
    ...{ policyDigest: "p", candidate: { session: "s", model: "m", provider: "p" } },
  };
  const review = at.turns({}).take(request, "first", async () => ({
    ...{ prompt: "Review it", profile: { agent: "claude", model: "model" }, kept: {} },
    reviewCommand: { base: BASE, brief: " Issue: PAS-1 ", earlier },
  }));
  await expect(review).rejects.toBeInstanceOf(CloseoutWaiting);
  expect((await at.sent()).reviewCommand).toEqual({ base: BASE, brief: "Issue: PAS-1", earlier });
});

test("a review that no runner has yet goes to the reviewer that is named now", async () => {
  const f = await fixture();
  const at = plane(f, "one");
  await at.look();
  expect(await at.look({ effort: "high" })).toMatchObject({ waits: [expect.any(String)] });
  expect((await reviews(f)).map(({ state }) => state)).toEqual(["cancelled", "waiting"]);
  const command = await at.sent();
  expect(command.profile).toMatchObject({ effort: "high" });
  const { waits } = (await at.look()) as { waits: string[] };
  expect((await f.read(waits[0]!)).state).toBe("away");
  await at.answer(command, FINDINGS);
  expect(await at.look()).toEqual({ found: ["It leaks."] });
});

test("the failures of a reviewer that was replaced don't count for the new one", async () => {
  const f = await fixture();
  const at = plane(f, "one");
  await at.look();
  for (const wait of [0, 10_000, 40_000]) {
    f.clock.advance(wait);
    await at.answer(await at.sent(), { stopReason: "error", errorMessage: "It crashed" });
    if (wait < 40_000) await at.look();
  }
  expect(await at.look({ effort: "high" })).toMatchObject({ waits: [expect.any(String)] });
  const command = await at.sent();
  expect(command.profile).toMatchObject({ effort: "high" });
  await at.answer(command);
  expect(await at.look({ effort: "high" })).toEqual({ found: [] });
});

test("a new round of the same review asks again", async () => {
  const f = await fixture();
  const at = plane(f, "one");
  await at.look();
  await at.answer(await at.sent(), FINDINGS);
  expect(await at.look()).toEqual({ found: ["It leaks."] });
  expect(await at.look({ round: 2 })).toMatchObject({ waits: [expect.any(String)] });
  await at.answer(await at.sent());
  expect(await at.look({ round: 2 })).toEqual({ found: [] });
});

/* Why: The runner of the item has one more account of the same agent. */
async function secondAccount(f: Fixture) {
  const [now, by] = [f.clock.now(), { userId: f.userId, workspaceId: f.workspaceId }];
  const { id: accountId } = await createAgentAccount(f.db, {
    ...{ ownerUserId: f.userId, workspaceId: f.workspaceId, agent: "claude", now },
  });
  await seedCredential(f.db, accountId, "claude", now);
  await bindAgentAccount(f.db, { ...by, accountId, runnerId: f.runnerId, now });
  await bindFixtureAccounts(f.db, f.runnerId, "claude");
  await offerFixtureModels(f.db, f.runnerId, "claude", ["model"]);
}

test("any control plane answers the tool call of a reviewer, once", async () => {
  const f = await fixture();
  const at = plane(f, "one");
  await at.look();
  const command = await at.sent();
  const grant = await at.grant(command);
  await at.work.event({
    ...{ ...grant, sequence: 1 },
    event: { type: "tool", name: "search", arguments: { text: "leak" } },
  });
  await at.work.event({ ...grant, sequence: 2, event: { type: "progress", text: "Half way." } });

  const handled: string[] = [];
  const jobs = new JobLoop(f.db, f.clock);
  const other = f.plane("two");
  registerExecutionEvents(f.db, jobs, async () => ({
    ...{ work: other.work, results: other.results },
    handlers: {
      async tool({ itemId, purpose }, { name, arguments: input }) {
        handled.push(`${purpose} ${itemId} ${name} ${JSON.stringify(input)}`);
        return { text: "x".repeat(100_000) };
      },
      async progress(_from, text) {
        handled.push(text);
      },
    },
  }));
  await jobs.tick([EXECUTION_EVENT_QUEUE]);
  await jobs.tick([EXECUTION_EVENT_QUEUE]);
  expect(await jobs.tick([EXECUTION_EVENT_QUEUE])).toBeNull();
  expect(handled).toEqual(['review item search {"text":"leak"}', "Half way."]);
  const { runId, generation } = grant;
  const saved = await f.db.run((q) => storedRunnerAnswerSteps(q, { runId, generation }, 1));
  const { text } = JSON.parse(saved!) as { text: string };
  expect(text.length).toBeGreaterThan(10_000);
  expect(saved!.length).toBeLessThanOrEqual(65_536);
});

test("the tool call of a review that ended gets no answer", async () => {
  const f = await fixture();
  const at = plane(f, "one");
  await at.look();
  const command = await at.sent();
  await at.work.event({
    ...{ ...(await at.grant(command)), sequence: 1 },
    event: { type: "tool", name: "search", arguments: {} },
  });
  await at.answer(command, { stopReason: "cancelled", cancelled: true });
  const jobs = new JobLoop(f.db, f.clock);
  registerExecutionEvents(f.db, jobs, async () => ({
    ...{ work: at.work, results: at.results },
    handlers: {
      tool: () => Promise.reject(new Error("Nobody waits for this.")),
      progress: () => Promise.reject(new Error("Nobody waits for this.")),
    },
  }));
  const job = await jobs.tick([EXECUTION_EVENT_QUEUE]);
  expect((await getJob(f.db, job!.id))?.status).toBe("done");
});
