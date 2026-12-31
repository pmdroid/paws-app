import { afterEach, describe, expect, test } from "bun:test";
import { DEFAULT_LEASE_MS, FakeClock } from "../src/core";
import {
  beginExecutionSteps,
  claimExecutionJobSteps,
  executionSteps,
  JobLoop,
  startExecutionSteps,
  syncSteps,
  type Db,
  type Execution,
  type ExecutionOutcome,
} from "../src/db";
import { actHere, ExecutionTaken, lookHere, registerExecutions } from "../src/executions";
import { seed } from "./pglite-fixtures";
import { serverPostgres, tempStore } from "./pglite";

const ends: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const end of ends.splice(0)) await end();
});

async function world(kind = "merge") {
  const base = process.env.PAWS_TEST_DATABASE_URL;
  const server = base ? await serverPostgres(base, 4) : null;
  const opened = server ? { db: server.store, close: () => server.close() } : await tempStore();
  ends.push(() => opened.close());
  const db: Db = opened.db;
  await seed(db, (q) => q.orm.insert(q.t.workspace).values({ id: "w", name: "W", createdAt: 1 }));
  const clock = new FakeClock(1_000);
  const id = await db.transaction((q) =>
    startExecutionSteps(
      q,
      {
        ...{ workspaceId: "w", team: null, kind, key: "k", input: {}, allowedBy: null },
        ...{ changes: true, limitMs: 60_000 },
      },
      clock.now(),
    ),
  );
  const looks: string[] = [];
  const look = (came: ExecutionOutcome = { result: "seen" }) => ({
    run: async (execution: Execution) => {
      looks.push(execution.id);
      return came;
    },
  });
  const never = new AbortController().signal;
  return {
    ...{ db, clock, id, looks },
    row: async () => (await db.run((q) => executionSteps(q, id)))!,
    act: () => actHere(db, clock, () => syncSteps(() => id)),
    look: (came?: ExecutionOutcome) => lookHere(db, clock, look(came), { id, kind }, never),
    lose: async () => {
      await db.transaction(function* (q) {
        const job = yield* claimExecutionJobSteps(q, id, clock.now());
        if (job) yield* beginExecutionSteps(q, job, id, clock.now());
      });
      clock.advance(DEFAULT_LEASE_MS + 1);
    },
    loop: async () => {
      const loop = new JobLoop(db, clock, { workerId: "loop" });
      await registerExecutions(db, loop, clock, { [kind]: look() }, never);
      while (await loop.tick());
    },
  };
}

describe("acting in the job of the one who asked", () => {
  test("the outcome is saved, and nobody else runs it", async () => {
    const w = await world();
    const act = w.act();
    let along = 0;
    await act.begin(() => syncSteps(() => void (along += 1)));
    await act.begin();
    await w.loop();
    expect(w.looks).toEqual([]);
    expect(await w.look()).toBe(false);
    await act.end({ result: "done here" });
    expect(await w.row()).toMatchObject({ state: "done", result: "done here", starts: 1 });
    expect(along).toBe(1);
    await w.loop();
    expect(w.looks).toEqual([]);
  });

  test("nothing is saved when nothing began", async () => {
    const w = await world();
    await w.act().end({ result: "nothing" });
    expect(await w.row()).toMatchObject({ state: "waiting", starts: 0 });
  });

  test("an execution that began once can't act again", async () => {
    const w = await world();
    await w.lose();
    await expect(w.act().begin()).rejects.toBeInstanceOf(ExecutionTaken);
    expect(await w.row()).toMatchObject({ state: "working", starts: 1 });
  });

  test("one that lost its lease may not act on, and its outcome is dropped", async () => {
    const w = await world();
    const act = w.act();
    await act.begin();
    w.clock.advance(DEFAULT_LEASE_MS + 1);
    expect(await w.look()).toBe(true);
    await expect(act.begin()).rejects.toBeInstanceOf(ExecutionTaken);
    await act.end({ result: "too late" });
    expect(await w.row()).toMatchObject({ state: "done", result: "seen", starts: 2 });
  });

  test("an outcome that nobody knows is looked at later", async () => {
    const w = await world();
    const act = w.act();
    await act.begin();
    await act.end({ later: w.clock.now() + 5_000, reason: "no answer" });
    await w.loop();
    expect(w.looks).toEqual([]);
    w.clock.advance(5_000);
    await w.loop();
    expect(await w.row()).toMatchObject({ state: "done", result: "seen" });
    expect(w.looks).toEqual([w.id]);
  });
});

describe("a kind that only looks", () => {
  test("it begins again after a loss, and a kind that acts doesn't", async () => {
    const looking = await world();
    await looking.lose();
    await looking.loop();
    expect(await looking.row()).toMatchObject({ state: "done", lost: 1 });
    const acting = await world("step");
    await acting.lose();
    await acting.loop();
    expect(await acting.row()).toMatchObject({ state: "unclear" });
    expect(acting.looks).toEqual([]);
  });

  test("a person has to look after too many losses", async () => {
    const w = await world();
    for (let lost = 0; lost < 6; lost += 1) await w.lose();
    await w.loop();
    expect(await w.row()).toMatchObject({ state: "unclear", result: null });
    expect(w.looks).toEqual([]);
  });
});
