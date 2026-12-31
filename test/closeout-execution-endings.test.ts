import { afterEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { CloseoutWaiting, JOB_KIND } from "../src/core";
import {
  cancelExecutionSteps,
  claimNextJobSteps,
  closeExpiredRunnerLeases,
  enqueueJob,
  EXECUTION_ENDED_QUEUE,
  parkCloseoutSteps,
  wakeWaitingJobSteps,
} from "../src/db";
import { readRunnerCommand } from "../src/executions";
import { checkCommands } from "../src/loop/check-commands";
import {
  RUNNER_LEASE_GRACE_MS,
  RUNNER_LEASE_MS,
  RunnerResultSchema,
  type RunnerCommand,
} from "../src/runner-protocol";
import { bindFixtureAccounts, seed } from "./pglite-fixtures";
import { LEASE_MS, reviewPlane, type Fixture, type Look } from "./review-plane";
import { BASE, HEAD, scan, workExecutionFixture } from "./work-execution-fixture";

const open: Fixture[] = [];

afterEach(async () => {
  for (const f of open.splice(0)) await f.close();
});

async function fixture(connections = 1) {
  const f = await workExecutionFixture(connections);
  open.push(f);
  await f.addAgent("claude");
  return f;
}

/* Why: One look of Closeout at a check with one command. */
async function lookAtCheck(f: Fixture): Promise<Look> {
  const now = () => f.clock.now();
  const commands = checkCommands(
    {
      ...{ store: f.db, now },
      async assertCurrent() {},
      async ready() {},
      read: (at) => readRunnerCommand(f.db, f.main, at),
    },
    {
      ...{ itemId: f.item.id, branch: "paws/item", base: BASE, head: HEAD, policyDigest: "p" },
      ...{ checkId: "security", binding: "h", checkoutExclusions: [] },
    },
  );
  try {
    await commands.run({ rulecheckMode: scan.rulecheckMode, tool: scan.tool });
    return { found: [] };
  } catch (error) {
    if (error instanceof CloseoutWaiting) return { waits: error.executions };
    return { failed: (error as Error).message };
  }
}

const kinds = {
  check: (f: Fixture) => () => lookAtCheck(f),
  review: (f: Fixture) => {
    const at = reviewPlane(f, "one");
    return () => at.look();
  },
};

/* Why: The turn of Closeout's own job, which ends when an answer isn't there yet. */
async function closeout(f: Fixture, look: () => Promise<Look>): Promise<Look | null> {
  const job = await f.db.run((q) =>
    claimNextJobSteps(q, {
      ...{ now: f.clock.now(), queues: [JOB_KIND.reverify], leaseMs: LEASE_MS, workerId: "one" },
    }),
  );
  if (!job) return null;
  const came = await look();
  if ("waits" in came)
    await f.db.transaction((q) =>
      parkCloseoutSteps(
        q,
        job,
        { itemId: f.item.id, executions: came.waits, runId: f.run.id },
        f.clock.now(),
      ),
    );
  return came;
}

async function wake(f: Fixture): Promise<void> {
  const job = await f.db.run((q) =>
    claimNextJobSteps(q, {
      ...{ now: f.clock.now(), queues: [EXECUTION_ENDED_QUEUE], leaseMs: LEASE_MS },
      workerId: "one",
    }),
  );
  const { execution } = job!.payload as { execution: string };
  await f.db.transaction((q) => wakeWaitingJobSteps(q, execution, f.clock.now()));
}

const start = (f: Fixture) =>
  enqueueJob(f.db, {
    queue: JOB_KIND.reverify,
    payload: { itemId: f.item.id },
    now: f.clock.now(),
  });

const cancel = (f: Fixture, id: string) =>
  f.db.transaction((q) => cancelExecutionSteps(q, id, "Stopped.", f.clock.now()));

type Sent = Extract<RunnerCommand, { type: "checks" | "review" }>;

async function sentOf(f: Fixture, executionId: string): Promise<Sent> {
  const row = await f.workOf(executionId);
  const found = (await f.commands()).find(({ id }) => id === row?.commandId);
  if (found?.type !== "checks" && found?.type !== "review") throw new Error("Nothing was sent.");
  return found;
}

const unclear = (f: Fixture, id: string) =>
  seed(f.db, (q) =>
    q.orm
      .update(q.t.execution)
      .set({ state: "unclear", reason: "Nobody knows.", endedAt: f.clock.now() })
      .where(eq(q.t.execution.id, id)),
  );

for (const [purpose, looks] of Object.entries(kinds))
  describe(`Closeout that waits for a ${purpose}`, () => {
    for (const sent of [false, true])
      test(`asks again when it was cancelled ${sent ? "on the runner" : "before it was sent"}`, async () => {
        const f = await fixture();
        const look = looks(f);
        await start(f);
        const { waits } = (await closeout(f, look)) as { waits: string[] };
        if (sent) expect(await f.main.pass()).toBe(waits[0]!);
        expect(await closeout(f, look)).toBeNull();
        expect(await cancel(f, waits[0]!)).toBe("cancelled");
        await wake(f);
        const next = (await closeout(f, look)) as { waits: string[] };
        expect(next.waits).not.toEqual(waits);
        expect(await f.read(next.waits[0]!)).toMatchObject({ number: 2, state: "waiting" });
      });

    test("goes on when it was cancelled before Closeout ended its turn", async () => {
      const f = await fixture();
      const look = looks(f);
      await start(f);
      const first = (await closeout(f, async () => {
        const came = (await look()) as { waits: string[] };
        await cancel(f, came.waits[0]!);
        return came;
      })) as { waits: string[] };
      const next = (await closeout(f, look)) as { waits: string[] };
      expect(next.waits).not.toEqual(first.waits);
    });

    /* Why: Only a change outside ends as unclear, and a check or a review makes none. Closeout still may not wait for it. */
    test("takes an unclear end as a failure", async () => {
      const f = await fixture();
      const look = looks(f);
      await start(f);
      const { waits } = (await closeout(f, look)) as { waits: string[] };
      expect(await f.read(waits[0]!)).toMatchObject({ changes: false });
      await unclear(f, waits[0]!);
      f.clock.advance(5 * 60_000);
      expect(await closeout(f, look)).toEqual({ failed: expect.any(String) });
    });
  });

/* Why: Who waits holds no slot, and who had it gives it up however its command ends. */
describe("a check and a review of one item that wait for the same slot", () => {
  const answer = async (f: Fixture, command: Sent, more: Record<string, unknown> = {}) => {
    const { runnerId, runId, generation } = command;
    await f.main.results.submit({
      ...{ runnerId, runId, generation, token: (await f.take(command)).token },
      result: RunnerResultSchema.parse({
        ...{ executionId: "01KD0000000000000000000000", commandId: command.id },
        ...{ role: command.type === "review" ? "reviewer" : "implementer", agentExited: true },
        ...{ stopReason: "end_turn", timedOut: false, cancelled: false, authRequired: false },
        ...(command.type === "review" ? { account: command.account, reviewText: "[]" } : {}),
        ...more,
      }),
    });
  };
  const ends: Record<string, (f: Fixture, command: Sent, id: string) => Promise<unknown>> = {
    "has its answer": (f, command) => answer(f, command),
    "failed on the runner": (f, command) =>
      answer(f, command, { stopReason: "error", errorMessage: "It crashed" }),
    async "was cancelled"(f, command, id) {
      await f.take(command);
      await cancel(f, id);
      await f.confirmStopped(command);
    },
    async "lost its runner for a while"(f, command) {
      await f.take(command);
      f.clock.advance(RUNNER_LEASE_MS + RUNNER_LEASE_GRACE_MS + 1);
      expect(await closeExpiredRunnerLeases(f.db, f.clock.now())).toEqual([command.runId]);
      await f.confirmStopped(command);
    },
  };

  for (const order of [
    ["check", "review"],
    ["review", "check"],
  ] as const)
    for (const [name, end] of Object.entries(ends))
      test(`the ${order[1]} runs once the ${order[0]} ${name}`, async () => {
        const f = await fixture();
        const ids: string[] = [];
        for (const purpose of order) {
          ids.push(((await kinds[purpose](f)()) as { waits: string[] }).waits[0]!);
          f.clock.advance(1);
        }
        const [first, second] = ids as [string, string];
        expect(await f.main.pass()).toBe(first);
        expect(await f.main.pass()).toBe(second);
        expect((await f.read(second)).state).toBe("waiting");
        await end(f, await sentOf(f, first), first);
        f.clock.advance(10_000);
        /* Why: The fixture's report of a stopped command says nothing about accounts. */
        await bindFixtureAccounts(f.db, f.runnerId, "claude");
        expect(await f.main.pass()).toBe(second);
        expect(await f.read(second)).toMatchObject({ state: "away" });
        expect(await f.occupied()).toEqual({ capacity: 1, occupied: 1 });
      });

  test("two control planes that send both at once send one after the other", async () => {
    const f = await fixture(4);
    const second = f.plane("two");
    const ids: string[] = [];
    for (const look of Object.values(kinds))
      ids.push(((await look(f)()) as { waits: string[] }).waits[0]!);
    const states = () => Promise.all(ids.map(async (id) => (await f.read(id)).state));
    const both = () => Promise.all([f.main.pass(), second.pass()]);
    await both();
    f.clock.advance(10_000);
    await both();
    const now = await states();
    expect(now.toSorted()).toEqual(["away", "waiting"]);
    const away = ids[now.indexOf("away")]!;
    await answer(f, await sentOf(f, away));
    f.clock.advance(10_000);
    await both();
    expect((await states()).toSorted()).toEqual(["away", "done"]);
  });
});
