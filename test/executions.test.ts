import { afterEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { FakeClock } from "../src/core";
import {
  answerExecutionSteps,
  awayExecutionSteps,
  beginExecutionSteps,
  cancelExecutionSteps,
  cancelTeamExecutionsSteps,
  claimNextJobSteps,
  executionJobKey,
  executionSteps,
  EXECUTION_QUEUE,
  holdExecutionSteps,
  isJobCurrentSteps,
  isOpenExecution,
  JobLoop,
  repairExecutionsSteps,
  retryExecutionSteps,
  saveExecutionSteps,
  sendExecutionSteps,
  startExecutionSteps,
  stopExecutionSteps,
  type Db,
  type Execution,
  type ExecutionClaim,
  type ExecutionOutcome,
  type NewExecution,
} from "../src/db";
import {
  Refused,
  registerExecutions,
  workOnExecution,
  type ExecutionKind,
  type SendExecution,
} from "../src/executions";
import { serverPostgres, tempStore } from "./pglite";
import { waitFor } from "./wait-for";

const LEASE = 30_000;
const never = new AbortController().signal;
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
  const claim = (workerId = "w") =>
    db.run((q) =>
      claimNextJobSteps(q, {
        now: clock.now(),
        queues: [EXECUTION_QUEUE],
        leaseMs: LEASE,
        workerId,
      }),
    );
  const pass = async (run: ExecutionKind["run"]) => {
    const job = await claim();
    if (!job) return false;
    await workOnExecution(db, clock, { step: { run }, merge: { run } }, job, never);
    return true;
  };
  const send = (sending: SendExecution, dispatchId: string, ms = 60_000) =>
    db.transaction((q) => sending(q, { dispatchId, until: clock.now() + ms }));
  const away = (held: ExecutionClaim, dispatchId: string, ms = 60_000) =>
    db.transaction((q) =>
      awayExecutionSteps(q, held, { dispatchId, until: clock.now() + ms }, clock.now()),
    );
  const begin = async (id: string, workerId?: string): Promise<ExecutionClaim> => {
    const job = (await claim(workerId))!;
    const begun = await db.transaction((q) => beginExecutionSteps(q, job, id, clock.now()));
    return { job, id, starts: begun!.starts };
  };
  const save = (held: ExecutionClaim, came: Parameters<typeof saveExecutionSteps>[2]) =>
    db.transaction((q) => saveExecutionSteps(q, held, came, clock.now()));
  const stop = (id: string) =>
    db.transaction((q) => cancelExecutionSteps(q, id, "Stopped.", clock.now()));
  const answer = (id: string, dispatchId: string, result: unknown) =>
    db.transaction((q) => answerExecutionSteps(q, id, dispatchId, { result }, clock.now()));
  const answerFailed = (id: string, dispatchId: string, failed: string) =>
    db.transaction((q) => answerExecutionSteps(q, id, dispatchId, { failed }, clock.now()));
  const retry = (id: string, input?: unknown) =>
    db.transaction((q) => retryExecutionSteps(q, id, "u", clock.now(), input));
  return {
    db,
    clock,
    start,
    read,
    jobs,
    claim,
    begin,
    save,
    pass,
    send,
    away,
    stop,
    answer,
    answerFailed,
    retry,
  };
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

  test.each([{ input: { a: 2 } }, { kind: "look" }, { changes: true }, { team: "other" }])(
    "the same key with %j is a mistake",
    async (more) => {
      const at = bench(await open());
      const id = await at.start("a");
      expect(await at.start("a", { input: { a: 1, b: 2 }, limitMs: 5, allowedBy: "u" })).toBe(id);
      await expect(at.start("a", more)).rejects.toThrow("already used");
      expect(await at.read(id)).toMatchObject({ allowedBy: null, limitMs: 60_000 });
    },
  );

  test("of eight starts with other input at once, only those that asked for what runs succeed", async () => {
    const at = bench(await open(10));
    for (let n = 0; n < 25; n++) {
      const asked = Array.from({ length: 8 }, (_, one) => ({ one: one % 4 }));
      const came = await Promise.allSettled(asked.map((input) => at.start(`a${n}`, { input })));
      const ids = came.flatMap((one) => (one.status === "fulfilled" ? [one.value] : []));
      expect(ids).toHaveLength(2);
      expect(new Set(ids).size).toBe(1);
      const { input } = await at.read(ids[0]!);
      expect(came.map(({ status }) => status === "fulfilled")).toEqual(
        asked.map((one) => Bun.deepEquals(one, input)),
      );
      for (const one of came)
        if (one.status === "rejected") expect(String(one.reason)).toContain("already used");
    }
  }, 60_000);

  test("a key stands for its first input, also after a retry changed it", async () => {
    const at = bench(await open());
    const first = await at.start("a", { input: { a: 1 } });
    await at.stop(first);
    const second = await at.retry(first, { a: 2 });
    expect(await at.start("a", { input: { a: 1 } })).toBe(second);
    for (const a of [2, 3])
      await expect(at.start("a", { input: { a } })).rejects.toThrow("already used");
  });

  test("a retry never gives an execution with somebody else's input", async () => {
    const at = bench(await open(10));
    const first = await at.start("a");
    await at.stop(first);
    const second = await at.retry(first, { a: 2 });
    expect(await at.retry(first, { a: 2 })).toBe(second);
    expect(await at.retry(first)).toBe(second);
    await expect(at.retry(first, { a: 3 })).rejects.toThrow("already goes on");
    await expect(at.retry(second, { a: 3 })).rejects.toThrow("already goes on");
    for (let n = 0; n < 25; n++) {
      const seen = await at.start(`b${n}`);
      await at.stop(seen);
      const command = { dispatchId: `one${n}`, until: at.clock.now() + 60_000 };
      const [retried, sent] = await Promise.allSettled([
        at.retry(seen, { from: "retry" }),
        at.db.transaction((q) =>
          sendExecutionSteps(
            q,
            wanted(`b${n}`, { input: { from: "send" } }),
            command,
            at.clock.now(),
          ),
        ),
      ]);
      for (const [came, from] of [
        [retried, "retry"],
        [sent, "send"],
      ] as const)
        if (came.status === "fulfilled")
          expect(await at.read(came.value)).toMatchObject({ number: 2, input: { from } });
      expect([retried.status, sent.status].toSorted()).toEqual(["fulfilled", "rejected"]);
    }
  }, 60_000);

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

  test.each(["another", "the same"])(
    "a worker that lost its lease can't send or finish, and %s worker that took over can",
    async (who) => {
      const at = bench(await open(3));
      const id = await at.start("a");
      const a = await at.begin(id, "a");
      at.clock.advance(LEASE + 1);
      const b = await at.begin(id, who === "another" ? "b" : "a");

      expect(await at.away(a, "from-a")).toBe(false);
      expect(await at.save(a, { result: "a" })).toBe(false);
      expect(await at.save(a, { later: at.clock.now(), reason: "a" })).toBe(false);
      expect(await at.save(a, { failed: "a", again: true })).toBe(false);
      expect(await at.save(a, { failed: "a", again: false })).toBe(false);
      expect(await at.save(a, "away")).toBe(false);
      expect(await at.read(id)).toMatchObject({ state: "working", errors: 0, dispatchId: null });
      expect(await at.jobs(executionJobKey(id))).toMatchObject([{ status: "running" }]);

      expect(await at.away(b, "from-b")).toBe(true);
      expect(await at.away(a, "from-a")).toBe(false);
      expect(await at.answer(id, "from-a", "x")).toBe("refused");
      expect(await at.answer(id, "from-b", "y")).toBe("saved");
      expect(await at.read(id)).toMatchObject({ state: "done", result: "y", lost: 1 });
    },
  );

  test("a lease that ran out sends nothing, also when nobody took over yet", async () => {
    const at = bench(await open());
    const id = await at.start("a");
    const a = await at.begin(id);
    at.clock.advance(LEASE);
    expect(await at.away(a, "late")).toBe(false);
    expect(await at.read(id)).toMatchObject({ state: "working", dispatchId: null });
  });

  test("a worker that put it off can't touch the next start, which it runs itself", async () => {
    const at = bench(await open());
    const id = await at.start("a");
    const a = await at.begin(id);
    expect(await at.save(a, { later: at.clock.now(), reason: "Full." })).toBe(true);
    const next = await at.begin(id);
    expect(await at.db.run((q) => isJobCurrentSteps(q, a.job))).toBe(false);
    expect(await at.away(a, "old")).toBe(false);
    expect(await at.save(a, { result: "old" })).toBe(false);
    expect(await at.save(next, { result: "new" })).toBe(true);
    expect(await at.read(id)).toMatchObject({ state: "done", result: "new", lost: 0 });
  });

  test("the command of a worker that lost its lease is rolled back", async () => {
    const at = bench(await open(3));
    const id = await at.start("a");
    const command = (name: string, send: SendExecution) =>
      at.db.transaction(function* (q) {
        yield* q.exec(q.orm.insert(q.t.workspace).values({ id: name, name, createdAt: 1 }));
        yield* send(q, { dispatchId: name, until: at.clock.now() + 60_000 });
      });
    const began = Promise.withResolvers<void>();
    const over = Promise.withResolvers<void>();
    const slow = at.pass(async (_execution, _signal, send) => {
      began.resolve();
      await over.promise;
      await command("from-a", send);
      return "away";
    });
    await began.promise;
    at.clock.advance(LEASE + 1);
    await at.pass(async (_execution, _signal, send) => {
      over.resolve();
      await slow;
      await command("from-b", send);
      return "away";
    });
    const saved = await at.db.run((q) => q.all(q.orm.select().from(q.t.workspace)));
    expect(saved.map((row) => row.id).toSorted()).toEqual(["from-b", "w"]);
    expect(await at.read(id)).toMatchObject({ state: "away", dispatchId: "from-b" });
  });

  test("a take-over and a late command at the same moment: only the newest start can send", async () => {
    const at = bench(await open(6));
    for (let n = 0; n < 40; n++) {
      const id = await at.start(`a${n}`);
      const a = await at.begin(id, "a");
      at.clock.advance(LEASE - 1);
      const job = await at.db.run((q) =>
        claimNextJobSteps(q, {
          now: at.clock.now() + 1,
          queues: [EXECUTION_QUEUE],
          leaseMs: LEASE,
          workerId: "b",
        }),
      );
      const [sent, begun] = await Promise.all([
        at.away(a, "from-a"),
        at.db.transaction((q) => beginExecutionSteps(q, job!, id, at.clock.now())),
      ]);
      expect(sent).toBe(false);
      expect(await at.away({ job: job!, id, starts: begun!.starts }, "from-b")).toBe(true);
      expect(await at.read(id)).toMatchObject({ state: "away", dispatchId: "from-b" });
      await at.stop(id);
    }
  }, 60_000);

  test("a take-over gives no more time, and the next attempt gets a time of its own", async () => {
    const at = bench(await open());
    const id = await at.start("a");
    await at.begin(id);
    expect(await at.read(id)).toMatchObject({ deadlineAt: 61_000 });
    at.clock.advance(LEASE + 1);
    const held = await at.begin(id);
    expect(await at.read(id)).toMatchObject({ lost: 1, deadlineAt: 61_000 });
    await at.save(held, { failed: "No answer.", again: true });
    at.clock.advance(10_000);
    await at.save(await at.begin(id), { later: at.clock.now(), reason: "Full." });
    await at.begin(id);
    expect(await at.read(id)).toMatchObject({ deadlineAt: at.clock.now() + 60_000 });
  });

  test("one whose time ran out while Paws was away goes on with its next attempt, three times at most", async () => {
    const at = bench(await open());
    const id = await at.start("a", { limitMs: LEASE });
    const lose = async () => {
      await at.begin(id);
      at.clock.advance(10 * 60_000);
      await at.pass(async () => ({ result: "too early" }));
    };
    await lose();
    expect(await at.read(id)).toMatchObject({
      ...{ state: "waiting", reason: "It took too long.", errors: 1, lost: 1, starts: 1 },
    });
    expect(await at.jobs(executionJobKey(id))).toMatchObject([
      { status: "pending", runAt: at.clock.now() + 10_000 },
    ]);
    at.clock.advance(10_000);
    await lose();
    at.clock.advance(40_000);
    await lose();
    expect(await at.read(id)).toMatchObject({
      ...{ state: "failed", reason: "It took too long.", errors: 3, lost: 3, starts: 3 },
    });
    expect(await at.jobs(executionJobKey(id))).toMatchObject([{ status: "done" }]);
  });

  test("a restart of ten minutes loses no work that changes nothing outside", async () => {
    const at = bench(await open());
    const id = await at.start("a", { limitMs: 2 * 60_000 });
    await at.begin(id);
    at.clock.advance(10 * 60_000);
    await at.pass(async () => ({ result: "too early" }));
    at.clock.advance(10_000);
    await at.pass(async () => ({ result: "came" }));
    expect(await at.read(id)).toMatchObject({ state: "done", result: "came", number: 1 });
  });

  test.each([
    { kind: "step", changes: false, state: "failed" },
    { kind: "step", changes: true, state: "unclear" },
    { kind: "merge", changes: true, state: "done" },
  ])("a result of $kind at its deadline ends as $state", async ({ kind, changes, state }) => {
    const at = bench(await open());
    const usage = { questions: 1, tokens: 9 };
    const come = async (key: string, ms: number) => {
      const id = await at.start(key, { kind, changes, limitMs: 100 });
      await at.pass(async () => {
        at.clock.advance(ms);
        return { result: "came", usage };
      });
      return at.read(id);
    };
    expect(await come("in time", 99)).toMatchObject({ state: "done", result: "came", usage });
    expect(await come("late", 100)).toMatchObject({
      ...{ state, usage, result: state === "done" ? "came" : null },
      reason: state === "done" ? null : "It took too long.",
    });
  });

  test("one whose time is over saves and sends nothing more", async () => {
    const at = bench(await open());
    const id = await at.start("a", { limitMs: 100 });
    const held = await at.begin(id);
    const hold = () => at.db.transaction((q) => holdExecutionSteps(q, held, at.clock.now()));
    at.clock.advance(99);
    expect(await hold()).toBe(true);
    at.clock.advance(1);
    expect(await hold()).toBe(false);
    expect(await at.away(held, "late")).toBe(false);
  });

  test("the time that is left ends a handler, also one that doesn't listen", async () => {
    const at = bench(await open());
    const id = await at.start("a", { limitMs: LEASE + 50 });
    await at.begin(id);
    at.clock.advance(LEASE + 1);
    let heard: AbortSignal | undefined;
    await at.pass((_execution, signal) => {
      heard = signal;
      return new Promise(() => {});
    });
    expect(heard?.aborted).toBe(true);
    expect(await at.read(id)).toMatchObject({
      ...{ state: "waiting", errors: 1, reason: "It took too long." },
    });
  });

  test("the fifth start that never came back ends it", async () => {
    const at = bench(await open());
    const id = await at.start("a", { limitMs: 10 * LEASE });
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

  test("starts that came to an end between lost ones are not counted together", async () => {
    const at = bench(await open());
    const id = await at.start("a");
    for (let n = 0; n < 7; n++) {
      await at.begin(id);
      at.clock.advance(LEASE + 1);
      expect(await at.save(await at.begin(id), { later: at.clock.now(), reason: "Wait." })).toBe(
        true,
      );
      expect(await at.read(id)).toMatchObject({ state: "waiting", lost: 0 });
    }
    await at.pass(async () => ({ result: 1 }));
    expect(await at.read(id)).toMatchObject({ state: "done" });
  });

  test.each([
    ["later", { later: 100_000, reason: "Wait." }],
    ["a failure that is tried again", { failed: "No answer.", again: true }],
  ])("%s that is saved right after its lease ran out is no lost start", async (_, came) => {
    const at = bench(await open());
    const id = await at.start("a");
    const held = await at.begin(id);
    at.clock.advance(LEASE + 1);
    expect(await at.save(held, came)).toBe(true);
    expect(await at.read(id)).toMatchObject({ state: "waiting", lost: 0 });
    at.clock.advance(200_000);
    await at.begin(id);
    expect(await at.read(id)).toMatchObject({ state: "working", lost: 0, starts: 2 });
  });

  test.each([
    ["a result", { result: "good" }, { state: "done", result: "good" }],
    ["an unclear end", { unclear: "Nobody knows." }, { state: "unclear" }],
    ["a refusal", { failed: "Not allowed.", again: false }, { state: "failed" }],
  ])(
    "%s right after its lease ran out counts until somebody takes the job",
    async (_, came, end) => {
      const at = bench(await open());
      const alone = await at.start("a");
      const held = await at.begin(alone, "a");
      at.clock.advance(LEASE + 1);
      expect(await at.save(held, came)).toBe(true);
      expect(await at.read(alone)).toMatchObject({ ...end, lost: 0, starts: 1 });
      expect(await at.jobs(`ended:${alone}`)).toHaveLength(1);

      const taken = await at.start("b");
      const old = await at.begin(taken, "a");
      at.clock.advance(LEASE + 1);
      const job = (await at.claim("b"))!;
      expect(await at.save(old, came)).toBe(false);
      expect(await at.read(taken)).toMatchObject({ state: "working", starts: 1 });
      await workOnExecution(
        at.db,
        at.clock,
        { step: { run: async () => ({ result: "second" }) } },
        job,
        never,
      );
      expect(await at.read(taken)).toMatchObject({ state: "done", result: "second", lost: 1 });
    },
  );

  test("the answer of a command counts after its deadline, until that ended the execution", async () => {
    const at = bench(await open());
    const send = async (key: string) => {
      const id = await at.start(key);
      await at.pass(async (_execution, _signal, sending) => {
        await at.send(sending, "one");
        return "away";
      });
      at.clock.advance(60_001);
      return id;
    };
    const late = await send("a");
    expect(await at.answer(late, "one", "sealed")).toBe("saved");
    expect(await at.read(late)).toMatchObject({ state: "done", result: "sealed" });
    const over = await send("b");
    await at.pass(async () => ({ result: "never" }));
    expect(await at.answer(over, "one", "sealed")).toBe("duplicate");
    expect(await at.read(over)).toMatchObject({ state: "failed", result: null });
  });

  test("an answer has to name the command, and the same one twice counts once", async () => {
    const at = bench(await open());
    const id = await at.start("a");
    await at.pass(async (_execution, _signal, send) => {
      expect(await at.answer(id, "one", "early")).toBe("refused");
      await at.send(send, "one");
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
    await at.pass(async (_execution, _signal, send) => {
      await at.send(send, "one");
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
    await at.pass(async (_execution, _signal, send) => {
      await at.send(send, "one");
      return "away";
    });
    at.clock.advance(60_000);
    await at.pass(async () => ({ result: "never" }));
    expect(await at.read(id)).toMatchObject({ state, reason: "It took too long." });
  });

  test("Stop never says that a command that is out changed nothing", async () => {
    const at = bench(await open());
    const reason = "Not any more.";
    const send = async (key: string, more: Partial<NewExecution> = {}, stopping = false) => {
      const id = await at.start(key, { changes: true, ...more });
      const held = await at.begin(id);
      expect(await at.away(held, "one", 1_000)).toBe(true);
      await at.save(held, "away");
      if (stopping)
        await at.db.run(({ exec, orm, t: { execution: e } }) =>
          exec(orm.update(e).set({ state: "stopping", reason }).where(eq(e.id, id))),
        );
      return id;
    };
    const ends = async (id: string, state: string, more = {}) =>
      expect(await at.read(id)).toMatchObject({ state, ...more });

    const stopped = await send("stopped");
    expect(await at.stop(stopped)).toBe("unclear");
    const asked = await send("asked");
    await at.db.transaction((q) => stopExecutionSteps(q, asked, reason, at.clock.now()));
    await ends(asked, "unclear", { reason });
    const ofTeam = await send("team", { team: "t" });
    const of = { workspaceId: "w", team: "t", kind: "step" };
    await at.db.transaction((q) => cancelTeamExecutionsSteps(q, of, reason, at.clock.now()));
    await ends(ofTeam, "unclear", { reason });

    const failed = await send("failed");
    expect(await at.answerFailed(failed, "one", "It broke.")).toBe("saved");
    await ends(failed, "unclear", { reason: "It broke." });
    const saidNo = await send("said no", {}, true);
    expect(await at.answerFailed(saidNo, "one", "It broke.")).toBe("saved");
    await ends(saidNo, "unclear", { reason });
    const did = await send("did", {}, true);
    expect(await at.answer(did, "one", "changed")).toBe("saved");
    await ends(did, "done", { result: "changed", reason: null });
    const silent = await send("silent", {}, true);
    at.clock.advance(1_001);
    await at.pass(async () => ({ result: "never" }));
    await ends(silent, "unclear", { reason });

    const harmless = await send("harmless", { changes: false }, true);
    expect(await at.answer(harmless, "one", "x")).toBe("saved");
    await ends(harmless, "cancelled", { reason });
  });

  test("Stop, an answer and the time limit at the same moment: one of them counts", async () => {
    const at = bench(await open(6));
    for (let n = 0; n < 60; n++) {
      const id = await at.start(`a${n}`);
      await at.pass(async (_execution, _signal, send) => {
        await at.send(send, "one", 500);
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
        const held = { job, id, starts: begun.starts };
        const kind = rand();
        let came: ExecutionOutcome | { failed: string; again: boolean } = { result: n };
        if (kind < 0.3) came = { failed: "no", again: true };
        else if (kind < 0.5 && (await at.away(held, `${id}-${ran}`, 40))) came = "away";
        if (crash()) return;
        await at.save(held, came);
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

  test("a wake-up that the queue gave up comes again, and one that came doesn't", async () => {
    const at = bench(await open());
    const setWake = (id: string, status: string) =>
      at.db.run((q) =>
        q.exec(
          q.orm
            .update(q.t.job)
            .set({ status })
            .where(eq(q.t.job.jobKey, `ended:${id}`)),
        ),
      );
    const repair = () => at.db.run((q) => repairExecutionsSteps(q, at.clock.now()));
    const [dead, heard] = [await at.start("a"), await at.start("b")];
    for (const id of [dead, heard]) await at.stop(id);
    await setWake(dead, "dead");
    await setWake(heard, "done");
    expect(await repair()).toBe(1);
    expect(await repair()).toBe(0);
    expect(await at.jobs(`ended:${dead}`)).toMatchObject([{ status: "pending", attempts: 0 }]);
    expect(await at.jobs(`ended:${heard}`)).toMatchObject([{ status: "done" }]);
  });

  test.each([
    ["given up", "dead", 60],
    ["cancelled", "cancelled", 60],
    ["removed", null, 5],
  ] as const)(
    "a wake-up that was %s comes again after Paws was off for days",
    async (_, status, days) => {
      const at = bench(await open());
      const id = await at.start("a");
      await at.stop(id);
      await at.db.run((q) => {
        const wake = eq(q.t.job.jobKey, `ended:${id}`);
        return q.exec(
          status
            ? q.orm.update(q.t.job).set({ status }).where(wake)
            : q.orm.delete(q.t.job).where(wake),
        );
      });
      at.clock.advance(days * 24 * 60 * 60_000);
      expect(await at.db.run((q) => repairExecutionsSteps(q, at.clock.now()))).toBe(1);
      expect(await at.jobs(`ended:${id}`)).toMatchObject([{ status: "pending" }]);
    },
  );

  test("a wake-up that came and was pruned doesn't come again", async () => {
    const at = bench(await open());
    const id = await at.start("a");
    await at.stop(id);
    at.clock.advance(7 * 24 * 60 * 60_000);
    await at.db.run((q) => q.exec(q.orm.delete(q.t.job).where(eq(q.t.job.jobKey, `ended:${id}`))));
    expect(await at.db.run((q) => repairExecutionsSteps(q, at.clock.now()))).toBe(0);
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

  test("a stop of Paws is no try, but what may have changed something is unclear", async () => {
    const at = bench(await open());
    const interrupt = async () => {
      const closing = new AbortController();
      const run: ExecutionKind["run"] = async (_, signal) => {
        closing.abort();
        signal.throwIfAborted();
        return { result: "never" };
      };
      const job = (await at.claim())!;
      await workOnExecution(at.db, at.clock, { step: { run } }, job, closing.signal);
    };
    const id = await at.start("a");
    for (let times = 0; times < 4; times += 1) {
      await interrupt();
      expect(await at.read(id)).toMatchObject({ state: "waiting", errors: 0 });
      at.clock.advance(60_000);
    }
    await at.pass(async () => ({ result: "good" }));
    expect(await at.read(id)).toMatchObject({ state: "done", result: "good" });
    const changing = await at.start("b", { changes: true });
    await interrupt();
    expect(await at.read(changing)).toMatchObject({ state: "unclear" });
  });

  test("nothing here can do an unknown kind", async () => {
    const at = bench(await open());
    const id = await at.start("a", { kind: "gone" });
    await at.pass(async () => ({ result: 1 }));
    expect(await at.read(id)).toMatchObject({ state: "failed" });
  });
});
