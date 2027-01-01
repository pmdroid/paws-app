import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { FakeClock } from "../src/core";
import {
  beginExecutionSteps,
  executionJobKey,
  extendJobLeaseSteps,
  failExecutionSteps,
  isOpenExecution,
  moveExecutionJobSteps,
  renewExecutionSteps,
  repairExecutionsSteps,
  settleExecutionSteps,
  stopExecutionSteps,
  type Db,
  type Execution,
  type ExecutionClaim,
} from "../src/db";
import { bench, closeStores, LEASE, open } from "./execution-bench";

/* Why: Every state that an execution can be in, with everything that can happen to it there. A dot means that nothing may
 * change, so what isn't allowed stands here too. Read a cell as "the state after it".
 */
const TABLES = {
  "changes nothing outside": `
              | begin     | result | later   | error   | refused | unclear | nobody | send | answer    | answerFailed | answerOther | cancel    | stop      | gone      | settle | repair
new           | working   | .      | .       | .       | .       | .       | .      | .    | .         | .            | .           | cancelled | cancelled | failed    | done   | .
waiting       | working   | .      | .       | .       | .       | .       | .      | .    | .         | .            | .           | cancelled | cancelled | failed    | done   | .
working       | .         | done   | waiting | waiting | failed  | unclear | failed | away | .         | .            | .           | cancelled | cancelled | failed    | done   | .
time over     | .         | failed | waiting | waiting | failed  | unclear | failed | .    | .         | .            | .           | cancelled | cancelled | failed    | done   | .
without lease | working   | done   | waiting | waiting | failed  | unclear | failed | .    | .         | .            | .           | cancelled | cancelled | failed    | done   | .
away          | .         | .      | .       | .       | .       | .       | .      | .    | done      | failed       | .           | cancelled | cancelled | failed    | done   | .
away, due     | failed    | .      | .       | .       | .       | .       | .      | .    | done      | failed       | .           | cancelled | cancelled | failed    | done   | .
stopping      | .         | .      | .       | .       | .       | .       | .      | .    | cancelled | cancelled    | .           | cancelled | .         | cancelled | done   | .
stopping, due | cancelled | .      | .       | .       | .       | .       | .      | .    | cancelled | cancelled    | .           | cancelled | cancelled | cancelled | done   | .
done          | .         | .      | .       | .       | .       | .       | .      | .    | .         | .            | .           | .         | .         | .         | .      | .
failed        | .         | .      | .       | .       | .       | .       | .      | .    | .         | .            | .           | .         | .         | .         | .      | .
cancelled     | .         | .      | .       | .       | .       | .       | .      | .    | .         | .            | .           | .         | .         | .         | .      | .
unclear       | .         | .      | .       | .       | .       | .       | .      | .    | .         | .            | .           | .         | .         | .         | .      | .
`,
  "changes something outside": `
              | begin   | result  | later   | error   | refused | unclear | nobody | send | answer | answerFailed | answerOther | cancel    | stop      | gone    | settle | repair
new           | working | .       | .       | .       | .       | .       | .      | .    | .      | .            | .           | cancelled | cancelled | failed  | done   | .
waiting       | working | .       | .       | .       | .       | .       | .      | .    | .      | .            | .           | cancelled | cancelled | failed  | done   | .
working       | .       | done    | waiting | unclear | failed  | unclear | failed | away | .      | .            | .           | unclear   | unclear   | unclear | done   | .
time over     | .       | unclear | waiting | unclear | failed  | unclear | failed | .    | .      | .            | .           | unclear   | unclear   | unclear | done   | .
without lease | unclear | done    | waiting | unclear | failed  | unclear | failed | .    | .      | .            | .           | unclear   | unclear   | unclear | done   | .
away          | .       | .       | .       | .       | .       | .       | .      | .    | done   | unclear      | .           | unclear   | unclear   | unclear | done   | .
away, due     | unclear | .       | .       | .       | .       | .       | .      | .    | done   | unclear      | .           | unclear   | unclear   | unclear | done   | .
stopping      | .       | .       | .       | .       | .       | .       | .      | .    | done   | unclear      | .           | unclear   | .         | unclear | done   | .
stopping, due | unclear | .       | .       | .       | .       | .       | .      | .    | done   | unclear      | .           | unclear   | unclear   | unclear | done   | .
done          | .       | .       | .       | .       | .       | .       | .      | .    | .      | .            | .           | .         | .         | .       | .      | .
failed        | .       | .       | .       | .       | .       | .       | .      | .    | .      | .            | .           | .         | .         | .       | .      | .
cancelled     | .       | .       | .       | .       | .       | .       | .      | .    | .      | .            | .           | .         | .         | .       | .      | .
unclear       | .       | .       | .       | .       | .       | .       | .      | .    | .      | .            | .           | .         | .         | .       | .      | .
`,
  "only looks when it begins again": `
              | begin   | result | later   | error   | refused | unclear | nobody | send | renew   | answer | answerFailed | answerOther | cancel    | stop      | gone    | settle | repair
new           | working | .      | .       | .       | .       | .       | .      | .    | .       | .      | .            | .           | cancelled | cancelled | failed  | done   | .
waiting       | working | .      | .       | .       | .       | .       | .      | .    | .       | .      | .            | .           | unclear   | unclear   | unclear | done   | .
working       | .       | done   | waiting | waiting | failed  | unclear | failed | away | .       | .      | .            | .           | unclear   | unclear   | unclear | done   | .
time over     | .       | done   | waiting | waiting | failed  | unclear | failed | away | working | .      | .            | .           | unclear   | unclear   | unclear | done   | .
without lease | working | done   | waiting | waiting | failed  | unclear | failed | .    | working | .      | .            | .           | unclear   | unclear   | unclear | done   | .
away          | .       | .      | .       | .       | .       | .       | .      | .    | .       | done   | unclear      | .           | unclear   | unclear   | unclear | done   | .
away, due     | unclear | .      | .       | .       | .       | .       | .      | .    | .       | done   | unclear      | .           | unclear   | unclear   | unclear | done   | .
stopping      | .       | .      | .       | .       | .       | .       | .      | .    | .       | done   | unclear      | .           | unclear   | .         | unclear | done   | .
stopping, due | unclear | .      | .       | .       | .       | .       | .      | .    | .       | done   | unclear      | .           | unclear   | unclear   | unclear | done   | .
done          | .       | .      | .       | .       | .       | .       | .      | .    | .       | .      | .            | .           | .         | .         | .       | .      | .
failed        | .       | .      | .       | .       | .       | .       | .      | .    | .       | .      | .            | .           | .         | .         | .       | .      | .
cancelled     | .       | .      | .       | .       | .       | .       | .      | .    | .       | .      | .            | .           | .         | .         | .       | .      | .
unclear       | .       | .      | .       | .       | .       | .       | .      | .    | .       | .      | .            | .           | .         | .         | .       | .      | .
`,
};

const KINDS = {
  "changes nothing outside": { kind: "step", changes: false },
  "changes something outside": { kind: "step", changes: true },
  "only looks when it begins again": { kind: "merge", changes: true },
};
type Name = keyof typeof KINDS;
type Bench = ReturnType<typeof bench>;
const LIMIT = 2 * LEASE - 2;

/* Why: Brings a new execution into a state only with what Paws itself does. */
const STATES: Record<string, (at: Bench, id: string) => Promise<ExecutionClaim | null>> = {
  new: async () => null,
  async waiting(at, id) {
    const held = await at.begin(id);
    await at.save(held, { later: at.clock.now(), reason: "Full." });
    return held;
  },
  working: (at, id) => at.begin(id),
  async "time over"(at, id) {
    const held = await at.begin(id);
    await at.db.run((q) => extendJobLeaseSteps(q, held.job, at.clock.now() + LEASE - 1, LEASE));
    at.clock.advance(LIMIT);
    return held;
  },
  async "without lease"(at, id) {
    const held = await at.begin(id);
    at.clock.advance(LEASE);
    return held;
  },
  away: (at, id) => sent(at, id),
  async "away, due"(at, id) {
    const held = await sent(at, id);
    at.clock.advance(60_000);
    return held;
  },
  stopping: (at, id) => stopping(at, id),
  async "stopping, due"(at, id) {
    const held = await stopping(at, id);
    at.clock.advance(20_000);
    return held;
  },
  async done(at, id) {
    const held = await at.begin(id);
    await at.save(held, { result: "first" });
    return held;
  },
  async failed(at, id) {
    const held = await at.begin(id);
    await at.save(held, { failed: "Refused.", again: false });
    return held;
  },
  async cancelled(at, id) {
    await at.stop(id);
    return null;
  },
  async unclear(at, id) {
    const held = await at.begin(id);
    await at.save(held, { unclear: "Nobody knows." });
    return held;
  },
};

async function sent(at: Bench, id: string) {
  const held = await at.begin(id);
  expect(await at.away(held, "command")).toBe(true);
  await at.save(held, "away");
  return held;
}

/* Why: Only a runner's command can be asked to stop, and that needs a whole runner. The rules after it are the same. */
async function stopping(at: Bench, id: string) {
  const held = await sent(at, id);
  const deadlineAt = at.clock.now() + 20_000;
  await at.db.transaction(function* (q) {
    const { execution: e } = q.t;
    const set = { state: "stopping" as const, deadlineAt, reason: "Stopped by a person." };
    yield* q.exec(q.orm.update(e).set(set).where(eq(e.id, id)));
    yield* moveExecutionJobSteps(q, id, deadlineAt);
  });
  return held;
}

type Event = (at: Bench, id: string, held: ExecutionClaim | null) => Promise<unknown>;
/* Why: What needs a claim is tried with the one that this control plane got when it began, however old that is. */
const by =
  (step: (at: Bench, held: ExecutionClaim) => Promise<unknown>): Event =>
  async (at, _id, held) =>
    held && (await step(at, held));
const saved = (came: Parameters<Bench["save"]>[1]) => by((at, held) => at.save(held, came));

const EVENTS: Record<string, Event> = {
  async begin(at, id) {
    const job = await at.claim("another");
    if (job) await at.db.transaction((q) => beginExecutionSteps(q, job, id, at.clock.now()));
  },
  result: saved({ result: "came" }),
  later: saved({ later: 1_000, reason: "Later." }),
  error: saved({ failed: "Broke.", again: true }),
  refused: saved({ failed: "No.", again: false }),
  unclear: saved({ unclear: "Nobody knows." }),
  nobody: saved("away"),
  send: by((at, held) => at.away(held, "next")),
  renew: by((at, held) => at.db.transaction((q) => renewExecutionSteps(q, held, at.clock.now()))),
  answer: (at, id) => at.answer(id, "command", "came"),
  answerFailed: (at, id) => at.answerFailed(id, "command", "Broke."),
  answerOther: (at, id) => at.answer(id, "other", "came"),
  cancel: (at, id) => at.stop(id),
  stop: (at, id) => at.db.transaction((q) => stopExecutionSteps(q, id, "Stopped.", at.clock.now())),
  gone: (at, id) =>
    at.db.transaction((q) => failExecutionSteps(q, id, "The machine is gone.", at.clock.now())),
  settle: (at, id) => at.db.transaction((q) => settleExecutionSteps(q, id, "came", at.clock.now())),
  repair: (at) => at.db.run((q) => repairExecutionsSteps(q, at.clock.now())),
};

let db: Db;
beforeAll(async () => {
  db = await open();
});
afterAll(closeStores);

/* Invariant: Whatever happened, one that ended has no job left and woke who asked, and an open one has its job. */
async function rightJobs(at: Bench, { id, state }: Execution) {
  const work = await at.jobs(executionJobKey(id));
  const wakes = await at.jobs(`ended:${id}`);
  if (isOpenExecution(state)) {
    expect([work[0]?.status, wakes.length]).toEqual([expect.stringMatching(/pending|running/), 0]);
  } else expect([work[0]?.status, wakes.length]).toEqual(["done", 1]);
}

const grid = (text: string) =>
  text
    .trim()
    .split("\n")
    .map((line) => line.split("|").map((word) => word.trim()));

describe("what can happen to an execution that", () => {
  test.each(Object.keys(TABLES) as Name[])(
    "%s",
    async (name) => {
      const [[, ...events], ...rows] = grid(TABLES[name]) as [string[], ...string[][]];
      const came = [];
      for (const [state] of rows as [string, ...string[]][]) {
        const at = bench(db, new FakeClock(1_000));
        let id = "";
        let held: ExecutionClaim | null = null;
        let before: Execution | null = null;
        const row = [state];
        for (const event of events) {
          if (!before) {
            id = await at.start(crypto.randomUUID(), { ...KINDS[name], limitMs: LIMIT });
            held = await STATES[state]!(at, id);
            before = await at.read(id);
          }
          await EVENTS[event]!(at, id, held);
          const after = await at.read(id);
          await rightJobs(at, after);
          const same = Bun.deepEquals(before, after);
          row.push(same ? "." : after.state);
          /* Why: Nothing changed, so the next event can be tried on the same one. Else its job must not be in the way. */
          if (!same) {
            await at.stop(id);
            before = null;
          }
        }
        await at.stop(id);
        came.push(row);
      }
      expect(came).toEqual(rows);
    },
    60_000,
  );

  test("every state and every event stands in the tables", () => {
    for (const table of Object.values(TABLES)) {
      const [head, ...rows] = grid(table);
      expect(rows.map(([state]) => state)).toEqual(Object.keys(STATES));
      expect(Object.keys(EVENTS).filter((event) => !head!.includes(event))).toEqual(
        table === TABLES["only looks when it begins again"] ? [] : ["renew"],
      );
    }
  });
});
