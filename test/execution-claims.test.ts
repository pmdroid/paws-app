import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import {
  askDeliverySteps,
  beginExecutionSteps,
  EXECUTION_QUEUE,
  executionJobKey,
  holdExecutionSteps,
  insertQueuedItem,
  MERGE_EXECUTION,
  moveExecutionJobSteps,
  reenqueueJobSteps,
  renewExecutionSteps,
  repairExecutionsSteps,
  sendExecutionSteps,
  type Db,
  type ExecutionClaim,
  type Job,
} from "../src/db";
import { bench, closeStores, LEASE, open, wanted } from "./execution-bench";
import { joinFakeWorkspaceSteps } from "./fake-workspace";

let db: Db;
beforeAll(async () => {
  db = await open(4);
});
afterAll(closeStores);

const LOOKS = { kind: "merge", changes: true };

function claims(name: string) {
  const at = bench(db);
  const now = () => at.clock.now();
  return {
    ...at,
    key: name,
    hold: (held: ExecutionClaim) => db.transaction((q) => holdExecutionSteps(q, held, now())),
    renew: (held: ExecutionClaim) => db.transaction((q) => renewExecutionSteps(q, held, now())),
    beginWith: (job: Job, id: string) =>
      db.transaction((q) => beginExecutionSteps(q, job, id, now())),
    repair: () => db.run((q) => repairExecutionsSteps(q, now())),
    runsAt: async (id: string) => (await at.jobs(executionJobKey(id)))[0]!.runAt,
  };
}

describe("whoever sent a command", () => {
  test.each([
    ["sends no second one", {}],
    ["sends no second one of a kind that looks", LOOKS],
  ])("%s", async (name, kind) => {
    const at = claims(name);
    const id = await at.start(name, kind);
    const held = await at.begin(id);
    expect(await at.hold(held)).toBe(true);
    expect(await at.away(held, "first")).toBe(true);
    expect([await at.hold(held), await at.renew(held), await at.away(held, "second")]).toEqual([
      ...[false, false, false],
    ]);
    expect(await at.read(id)).toMatchObject({ state: "away", dispatchId: "first" });
    await at.stop(id);
  });

  test("may be gone before it let the job go, and the command still has its whole time", async () => {
    const at = claims("gone");
    const id = await at.start(at.key, { limitMs: 2 * LEASE });
    const held = await at.begin(id);
    await at.away(held, "command", 10 * LEASE);
    const { deadlineAt } = await at.read(id);
    at.clock.advance(LEASE);
    const job = (await at.claim("another"))!;
    expect(await at.beginWith(job, id)).toBeNull();
    expect(await at.read(id)).toMatchObject({ state: "away", deadlineAt });
    expect(await at.runsAt(id)).toBe(deadlineAt!);
    expect(await at.answer(id, "command", "came")).toBe("saved");
    expect(await at.read(id)).toMatchObject({ state: "done" });
  });
});

describe("a claim", () => {
  test("that was renewed before a change outside keeps everybody else away again", async () => {
    const at = claims("renewed");
    const id = await at.start(at.key, LOOKS);
    const held = await at.begin(id);
    at.clock.advance(LEASE + 1);
    expect(await at.renew(held)).toBe(true);
    expect(await at.claim("another")).toBeNull();
    at.clock.advance(LEASE - 1);
    expect(await at.claim("another")).toBeNull();
    at.clock.advance(1);
    expect(await at.claim("another")).not.toBeNull();
    expect([await at.hold(held), await at.renew(held)]).toEqual([false, false]);
    await at.stop(id);
  });

  test("begins nothing once somebody else has the job", async () => {
    const at = claims("late begin");
    const id = await at.start(at.key);
    const slow = (await at.claim("slow"))!;
    at.clock.advance(LEASE);
    const other = (await at.claim("other"))!;
    expect(await at.beginWith(slow, id)).toBeNull();
    expect(await at.read(id)).toMatchObject({ state: "waiting", starts: 0 });
    expect(await at.beginWith(other, id)).toMatchObject({ state: "working", starts: 1 });
    expect(await at.beginWith(slow, id)).toBeNull();
    expect(await at.read(id)).toMatchObject({ state: "working", starts: 1, lost: 0 });
    await at.stop(id);
  });

  test("doesn't bring one back that is over, however its job came back", async () => {
    const at = claims("over");
    const id = await at.start(at.key);
    await at.save(await at.begin(id), { result: "first" });
    const before = await at.read(id);
    await db.run((q) =>
      reenqueueJobSteps(q, {
        ...{ queue: EXECUTION_QUEUE, jobKey: executionJobKey(id), payload: { execution: id } },
        ...{ runAt: at.clock.now(), now: at.clock.now() },
      }),
    );
    expect(await at.beginWith((await at.claim())!, id)).toBeNull();
    expect(await at.read(id)).toEqual(before);
    expect((await at.jobs(executionJobKey(id)))[0]!.status).toBe("done");
  });
});

describe("the time of an execution", () => {
  test("a look that comes later keeps the deadline of the change outside", async () => {
    const at = claims("deadline");
    const id = await at.start(at.key, LOOKS);
    const held = await at.begin(id);
    const { deadlineAt } = await at.read(id);
    at.clock.advance(5);
    await at.save(held, { later: at.clock.now(), reason: "Not to be seen yet." });
    expect((await at.read(id)).deadlineAt).toBe(deadlineAt);
    at.clock.advance(5);
    await at.begin(id);
    expect((await at.read(id)).deadlineAt).toBe(deadlineAt);
    await at.stop(id);
  });

  test("the repair of a lost job leaves a command alone until its time is over", async () => {
    const at = claims("lost job");
    const id = await at.start(at.key);
    const held = await at.begin(id);
    await at.away(held, "command");
    await at.save(held, "away");
    await db.run((q) =>
      q.exec(q.orm.delete(q.t.job).where(eq(q.t.job.jobKey, executionJobKey(id)))),
    );
    expect(await at.repair()).toBe(1);
    expect(await at.runsAt(id)).toBe((await at.read(id)).deadlineAt!);
    await at.stop(id);
  });

  test("a stop that waits for the command is looked at when that time is over", async () => {
    const at = claims("stop time");
    const id = await at.start(at.key);
    const held = await at.begin(id);
    await at.away(held, "command", 10 * LEASE);
    await at.save(held, "away");
    await db.transaction((q) => moveExecutionJobSteps(q, id, at.clock.now() + 1));
    expect(await at.runsAt(id)).toBe(at.clock.now() + 1);
    await at.stop(id);
  });
});

/* Why: Only Postgres lets them meet, PGlite takes them one after another. */
test("four control planes that repair at once put each lost job back once", async () => {
  const at = claims("repair");
  for (let round = 0; round < 10; round++) {
    const waits = await at.start(`waits ${round}`);
    const ended = await at.start(`ended ${round}`);
    await at.stop(ended);
    const lost = [executionJobKey(waits), `ended:${ended}`];
    await db.run((q) => q.exec(q.orm.delete(q.t.job).where(inArray(q.t.job.jobKey, lost))));
    await Promise.all(Array.from({ length: 4 }, at.repair));
    for (const key of lost)
      expect((await at.jobs(key)).map(({ status }) => status)).toEqual(["pending"]);
    await at.stop(waits);
  }
});

describe("only one of an ask is open", () => {
  test("a command can't be sent beside one that is still open", async () => {
    const at = claims("beside");
    const id = await at.start(at.key);
    const until = at.clock.now() + LEASE;
    const send = () =>
      db.transaction((q) =>
        sendExecutionSteps(q, wanted(at.key), { dispatchId: "command", until }, at.clock.now()),
      );
    await expect(send()).rejects.toThrow("still open");
    await at.stop(id);
    const next = await send();
    expect(await at.read(next)).toMatchObject({ state: "away", number: 2, starts: 1 });
    await at.stop(next);
  });

  test("a second press on Try again gives what the first one started", async () => {
    const at = claims("again");
    const first = await at.start(at.key);
    expect(await at.retry(first)).toBe(first);
    await at.stop(first);
    const second = await at.retry(first);
    expect(second).not.toBe(first);
    await at.stop(second);
    expect(await at.retry(first)).toBe(second);
    const third = await at.retry(second);
    expect(await at.read(third)).toMatchObject({ state: "waiting", number: 3 });
    await at.stop(third);
  });

  test("a merge that is open stays the only one when another commit is asked for", async () => {
    const at = claims("merge");
    const now = at.clock.now();
    const item = { itemId: "two commits", repository: "acme/app", number: 1, url: null };
    await insertQueuedItem(db, { id: item.itemId, now, sessionKey: "two commits" });
    await db.transaction((q) => joinFakeWorkspaceSteps(q, item.itemId, true));
    const ask = (head: string) =>
      db.transaction((q) => askDeliverySteps(q, MERGE_EXECUTION, { ...item, head }, now));
    const first = await ask("a".repeat(40));
    expect(await ask("b".repeat(40))).toBe(first);
    expect(await at.read(first)).toMatchObject({ number: 1, input: { head: "a".repeat(40) } });
    await at.stop(first);
    const second = await ask("b".repeat(40));
    expect(await at.read(second)).toMatchObject({ number: 2, input: { head: "b".repeat(40) } });
    await at.stop(second);
  });
});
