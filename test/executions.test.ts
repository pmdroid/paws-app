import { afterEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { FakeClock } from "../src/core";
import {
  answerExecutionSteps,
  awayExecutionSteps,
  beginExecutionSteps,
  cancelExecutionSteps,
  claimNextJobSteps,
  executionJobKey,
  executionSteps,
  EXECUTION_QUEUE,
  isOpenExecution,
  JobLoop,
  repairExecutionsSteps,
  retryExecutionSteps,
  saveExecutionSteps,
  startExecutionSteps,
  type Db,
  type Execution,
  type ExecutionOutcome,
  type NewExecution,
} from "../src/db";
import {
  Refused,
  registerExecutions,
  workOnExecution,
  type ExecutionKind,
} from "../src/executions";
import { serverPostgres, tempStore } from "./pglite";
import { waitFor } from "./wait-for";

const LEASE = 30_000;
const stores: { close(): Promise<void> }[] = [];

afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
});

async function open(connections = 1): Promise<Db> {
  const base = process.env.PAWS_TEST_DATABASE_URL;
  let db: Db;
  if (base) {
    const server = await serverPostgres(base, connections);
    stores.push(server);
    db = server.store;
  } else {
    const store = await tempStore();
    stores.push(store);
    db = store.db;
  }
  await db.run(function* (q) {
    yield* q.exec(q.orm.insert(q.t.workspace).values({ id: "w", name: "W", createdAt: 1 }));
    yield* q.exec(
      q.orm
        .insert(q.t.workspaceUser)
        .values({ id: "u", name: "U", email: "u@example.com", linearUserId: "lin-u" }),
    );
  });
  return db;
}

const wanted = (key: string, more: Partial<NewExecution> = {}): NewExecution => ({
  workspaceId: "w",
  team: null,
  kind: "step",
  key,
  input: { b: 2, a: 1 },
  changes: false,
  allowedBy: null,
  limitMs: 60_000,
  ...more,
});

function bench(db: Db, clock = new FakeClock(1_000)) {
  const start = (key: string, more?: Partial<NewExecution>) =>
    db.transaction((q) => startExecutionSteps(q, wanted(key, more), clock.now()));
  const read = async (id: string) => (await db.run((q) => executionSteps(q, id))) as Execution;
  const jobs = (key: string) =>
    db.run((q) => q.all(q.orm.select().from(q.t.job).where(eq(q.t.job.jobKey, key))));
  const claim = () =>
    db.run((q) =>
      claimNextJobSteps(q, {
        now: clock.now(),
        queues: [EXECUTION_QUEUE],
        leaseMs: LEASE,
        workerId: "w",
      }),
    );
  const pass = async (run: ExecutionKind["run"]) => {
    const job = await claim();
    if (!job) return false;
    await workOnExecution(db, clock, { step: { run } }, job, new AbortController().signal);
    return true;
  };
  const send = (execution: Execution, dispatchId: string, ms = 60_000) =>
    db.transaction((q) =>
      awayExecutionSteps(q, execution.id, { dispatchId, until: clock.now() + ms }),
    );
  const stop = (id: string) =>
    db.transaction((q) => cancelExecutionSteps(q, id, "Stopped.", clock.now()));
  const answer = (id: string, dispatchId: string, result: unknown) =>
    db.transaction((q) => answerExecutionSteps(q, id, dispatchId, { result }, clock.now()));
  const retry = (id: string, input?: unknown) =>
    db.transaction((q) => retryExecutionSteps(q, id, "u", clock.now(), input));
  return { db, clock, start, read, jobs, claim, pass, send, stop, answer, retry };
}

describe("execution", () => {
  test("ten starts and ten presses on Retry at once give one each", async () => {
    const at = bench(await open(10));
    const ids = await Promise.all(Array.from({ length: 10 }, () => at.start("a")));
    expect(new Set(ids).size).toBe(1);
    await at.stop(ids[0]!);
    expect(await at.start("a")).toBe(ids[0]!);
    const again = await Promise.all(Array.from({ length: 10 }, () => at.retry(ids[0]!)));
    expect(new Set(again).size).toBe(1);
    expect(await at.read(again[0]!)).toMatchObject({
      number: 2,
      state: "waiting",
      allowedBy: "u",
      input: { a: 1, b: 2 },
    });
    await at.stop(again[0]!);
    expect(await at.retry(ids[0]!)).toBe(again[0]!);
  });

  test("the same key with other input is a mistake", async () => {
    const at = bench(await open());
    const id = await at.start("a");
    expect(await at.start("a", { input: { a: 1, b: 2 } })).toBe(id);
    await expect(at.start("a", { input: { a: 2 } })).rejects.toThrow("already used");
  });

  test("a result ends it once, with its usage and one wake-up", async () => {
    const at = bench(await open());
    const id = await at.start("a");
    const usage = { questions: 2, tokens: 30 };
    expect(await at.pass(async () => ({ result: null, usage }))).toBe(true);
    expect(await at.read(id)).toMatchObject({ state: "done", result: null, usage, endedAt: 1_000 });
    expect(await at.jobs(executionJobKey(id))).toMatchObject([{ status: "done" }]);
    expect(await at.jobs(`ended:${id}`)).toMatchObject([{ status: "pending" }]);
    expect(await at.pass(async () => ({ result: 1 }))).toBe(false);
  });

  test("an error waits 10 seconds, then 40, and the third one ends it", async () => {
    const at = bench(await open());
    const id = await at.start("a");
    const fails = () => at.pass(() => Promise.reject(new Error("no")));
    expect(await fails()).toBe(true);
    expect(await at.read(id)).toMatchObject({ state: "waiting", errors: 1, reason: "no" });
    at.clock.advance(9_999);
    expect(await fails()).toBe(false);
    at.clock.advance(1);
    expect(await fails()).toBe(true);
    at.clock.advance(39_999);
    expect(await fails()).toBe(false);
    at.clock.advance(1);
    expect(await fails()).toBe(true);
    expect(await at.read(id)).toMatchObject({ state: "failed", errors: 3, reason: "no" });
  });

  test("a refusal ends it at once, and a limit counts as nothing", async () => {
    const at = bench(await open());
    const refused = await at.start("a");
    await at.pass(() => Promise.reject(new Refused("not allowed")));
    expect(await at.read(refused)).toMatchObject({ state: "failed", errors: 0 });
    const later = await at.start("b");
    for (let n = 0; n < 12; n++) {
      await at.pass(async () => ({ later: at.clock.now() + 5, reason: "tomorrow" }));
      expect(await at.read(later)).toMatchObject({ state: "waiting", errors: 0, lost: 0 });
      at.clock.advance(5);
    }
    expect(await at.jobs(executionJobKey(later))).toMatchObject([
      { status: "pending", attempts: 0 },
    ]);
  });

  test("one that changes something outside is never repeated", async () => {
    const at = bench(await open());
    const wrong = await at.start("a", { changes: true });
    await at.pass(() => Promise.reject(new Error("the line broke")));
    expect(await at.read(wrong)).toMatchObject({ state: "unclear", reason: "the line broke" });

    const lost = await at.start("b", { changes: true });
    const job = await at.claim();
    await at.db.transaction((q) => beginExecutionSteps(q, job!, lost, at.clock.now()));
    at.clock.advance(LEASE + 1);
    await at.pass(async () => ({ result: "a second time" }));
    expect(await at.read(lost)).toMatchObject({ state: "unclear", lost: 1 });

    const stopped = await at.start("c", { changes: true });
    await at.pass(async () => {
      expect(await at.stop(stopped)).toBe("unclear");
      return { result: "late" };
    });
    expect(await at.read(stopped)).toMatchObject({ state: "unclear", result: null });
    const waiting = await at.start("d", { changes: true });
    expect(await at.stop(waiting)).toBe("cancelled");
  });

  test("a slow worker's late answer is dropped, without a second lease", async () => {
    const at = bench(await open(3));
    const id = await at.start("a");
    const late = Promise.withResolvers<ExecutionOutcome>();
    const began = Promise.withResolvers<void>();
    const slow = at.pass(() => {
      began.resolve();
      return late.promise;
    });
    await began.promise;
    at.clock.advance(LEASE + 1);
    await at.pass(async () => ({ result: "second" }));
    late.resolve({ result: "first" });
    await slow;
    expect(await at.read(id)).toMatchObject({ state: "done", result: "second", lost: 1 });
    expect(await at.jobs(`ended:${id}`)).toHaveLength(1);
  });

  test("the fifth start that never came back ends it", async () => {
    const at = bench(await open());
    const id = await at.start("a");
    for (let n = 0; n < 5; n++) {
      const job = await at.claim();
      expect(
        await at.db.transaction((q) => beginExecutionSteps(q, job!, id, at.clock.now())),
      ).toBeTruthy();
      at.clock.advance(LEASE + 1);
    }
    await at.pass(async () => ({ result: 1 }));
    expect(await at.read(id)).toMatchObject({ state: "failed", lost: 5 });
  });

  test("an answer has to name the command, and the same one twice counts once", async () => {
    const at = bench(await open());
    const id = await at.start("a");
    await at.pass(async (execution) => {
      expect(await at.answer(id, "one", "early")).toBe("refused");
      expect(await at.send(execution, "one")).toBe(true);
      return "away";
    });
    expect(await at.read(id)).toMatchObject({ state: "away", dispatchId: "one" });
    expect(await at.pass(async () => ({ result: "again" }))).toBe(false);
    expect(await at.answer(id, "older", "x")).toBe("refused");
    expect(await at.answer(id, "one", "x")).toBe("saved");
    expect(await at.answer(id, "one", "y")).toBe("duplicate");
    expect(await at.read(id)).toMatchObject({ state: "done", result: "x" });
  });

  test("an answer that comes before the job is parked counts", async () => {
    const at = bench(await open());
    const id = await at.start("a");
    await at.pass(async (execution) => {
      await at.send(execution, "one");
      expect(await at.answer(id, "one", "quick")).toBe("saved");
      return "away";
    });
    expect(await at.read(id)).toMatchObject({ state: "done", result: "quick" });
    expect(await at.jobs(executionJobKey(id))).toMatchObject([{ status: "done" }]);
  });

  test.each([
    { changes: false, state: "failed" },
    { changes: true, state: "unclear" },
  ])("a runner that never answers ends as $state", async ({ changes, state }) => {
    const at = bench(await open());
    const id = await at.start("a", { changes });
    await at.pass(async (execution) => {
      await at.send(execution, "one");
      return "away";
    });
    at.clock.advance(60_000);
    await at.pass(async () => ({ result: "never" }));
    expect(await at.read(id)).toMatchObject({ state, reason: "It took too long." });
  });

  test("Stop, an answer and the time limit at the same moment: one of them counts", async () => {
    const at = bench(await open(6));
    for (let n = 0; n < 60; n++) {
      const id = await at.start(`a${n}`);
      await at.pass(async (execution) => {
        await at.send(execution, "one", 500);
        return "away";
      });
      at.clock.advance(501);
      const [stopped, first, , second] = await Promise.all([
        at.stop(id),
        at.answer(id, "one", "x"),
        at.pass(async () => ({ result: "never" })),
        at.answer(id, "one", "y"),
      ]);
      const { state } = await at.read(id);
      const counted = [stopped !== null, first === "saved", second === "saved"];
      expect(counted.filter(Boolean)).toHaveLength(state === "failed" ? 0 : 1);
      expect(await at.jobs(`ended:${id}`)).toHaveLength(1);
      expect(await at.jobs(executionJobKey(id))).toMatchObject([{ status: "done" }]);
    }
  }, 60_000);

  test("two control planes that stop at random points end every execution once", async () => {
    const at = bench(await open(6));
    let seed = 11;
    const rand = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    let crashes = 0;
    for (let n = 0; n < 80; n++) {
      const changes = n % 4 === 0;
      const id = await at.start(`a${n}`, { changes, limitMs: 40 });
      let ran = 0;
      const crash = () => rand() < 0.2 && ++crashes > 0;
      const go = async () => {
        const job = await at.claim();
        if (!job || crash()) return;
        const { db, clock } = at;
        const begun = await db.transaction((q) => beginExecutionSteps(q, job, id, clock.now()));
        if (!begun || crash()) return;
        ran += 1;
        const kind = rand();
        let came: ExecutionOutcome | { failed: string; again: boolean } = { result: n };
        if (kind < 0.3) came = { failed: "no", again: true };
        else if (kind < 0.5 && (await at.send(begun, `${id}-${ran}`, 40))) came = "away";
        if (crash()) return;
        await db.transaction((q) => saveExecutionSteps(q, job, id, came, clock.now()));
      };
      const stopAt = rand() < 0.2 ? Math.floor(rand() * 4) : -1;
      let row = await at.read(id);
      for (let k = 0; k < 60 && isOpenExecution(row.state); k++) {
        await Promise.all([go(), go(), ...(k === stopAt ? [at.stop(id)] : [])]);
        row = await at.read(id);
        if (row.state === "away" && rand() < 0.5) await at.answer(id, row.dispatchId!, "machine");
        at.clock.advance(LEASE + 11_000);
        row = await at.read(id);
      }
      expect(isOpenExecution(row.state)).toBe(false);
      expect(await at.jobs(`ended:${id}`)).toHaveLength(1);
      expect(await at.jobs(executionJobKey(id))).toMatchObject([{ status: "done" }]);
      if (changes) expect(ran).toBeLessThanOrEqual(1);
      expect(row.state === "done").toBe(row.result !== null);
    }
    expect(crashes).toBeGreaterThan(20);
  }, 120_000);

  test("the repair arms an open one, closes a job that is over and wakes the one who asked", async () => {
    const at = bench(await open());
    const { db, clock } = at;
    const setJob = (key: string, status: string) =>
      db.run((q) => q.exec(q.orm.update(q.t.job).set({ status }).where(eq(q.t.job.jobKey, key))));
    const drop = (key: string) =>
      db.run((q) => q.exec(q.orm.delete(q.t.job).where(eq(q.t.job.jobKey, key))));
    const [dead, gone, over] = [await at.start("a"), await at.start("b"), await at.start("c")];
    await at.stop(over!);
    await setJob(executionJobKey(dead!), "dead");
    await drop(executionJobKey(gone!));
    await setJob(executionJobKey(over!), "pending");
    await drop(`ended:${over}`);
    const repair = () => db.run((q) => repairExecutionsSteps(q, clock.now()));
    expect(await repair()).toBe(4);
    expect(await repair()).toBe(0);
    for (const id of [dead!, gone!])
      expect(await at.jobs(executionJobKey(id))).toMatchObject([
        { status: "pending", attempts: 0, payload: { execution: id } },
      ]);
    expect(await at.jobs(executionJobKey(over!))).toMatchObject([{ status: "done" }]);
    expect(await at.jobs(`ended:${over}`)).toMatchObject([{ status: "pending" }]);
  });

  test("the job loop runs it to its end and wakes the one who asked", async () => {
    const at = bench(await open());
    const loop = new JobLoop(at.db, at.clock, { pollMs: 5 });
    const closing = new AbortController();
    const ended: string[] = [];
    let tries = 0;
    const kinds = {
      step: {
        run: async () => {
          tries += 1;
          if (tries === 1) throw new Error("once");
          return { result: "good" };
        },
        ended: async ({ id, state }: Execution) => {
          ended.push(`${id} ${state}`);
        },
      },
    };
    await registerExecutions(at.db, loop, at.clock, kinds, closing.signal);
    const id = await at.start("a");
    await waitFor(async () => {
      await loop.tick();
      return (await at.read(id)).errors > 0;
    });
    expect(await at.jobs(executionJobKey(id))).toMatchObject([{ status: "pending", attempts: 0 }]);
    at.clock.advance(10_000);
    await waitFor(async () => {
      await loop.tick();
      return ended.length > 0;
    });
    expect(ended).toEqual([`${id} done`]);
  });

  test("nothing here can do an unknown kind", async () => {
    const at = bench(await open());
    const id = await at.start("a", { kind: "gone" });
    await at.pass(async () => ({ result: 1 }));
    expect(await at.read(id)).toMatchObject({ state: "failed" });
  });
});
