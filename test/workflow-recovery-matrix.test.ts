import { pickUpWork } from "./pickup";
import { describe, expect, test } from "bun:test";
import { holdsExecution, holdsSlot, JOB_KIND, lifeOf, type WorkItemState } from "../src/core";
import { eq } from "drizzle-orm";
import {
  listJobs,
  pgSchema,
  setJournalSink,
  stepLifeSteps,
  stepLives,
  waitsForTurn,
  type Job,
} from "../src/db";
import {
  AGENT_QUEUES,
  FIXTURES,
  HOUR,
  MINUTE,
  SETTLE_MS,
  World,
  allowWrites,
  dump,
  factsOf,
  failWrites,
  injectedWriteFailure,
  violations,
  type Fixture,
} from "./workflow-world";

type Entry = {
  startup: boolean;
  longGap?: true;
  graceful?: true;
  run: (w: World) => Promise<void>;
};

const WRITE_FAILURES = [
  "AFTER INSERT ON job",
  "AFTER UPDATE ON work_item",
  "AFTER INSERT ON work_item_event",
];

const ENTRIES: Record<string, Entry> = {
  crash: {
    startup: true,
    run: async (w) => {
      await w.crash();
      await w.start();
    },
  },
  sigterm: {
    startup: true,
    graceful: true,
    run: async (w) => {
      await w.stop();
      await w.start();
    },
  },
  repeated_startup: {
    startup: true,
    run: async (w) => {
      for (let n = 0; n < 3; n++) {
        await w.crash();
        w.advance(MINUTE);
        await w.start();
      }
    },
  },
  partition: {
    startup: false,
    run: async (w) => {
      for (let elapsed = 0; elapsed < SETTLE_MS; elapsed += MINUTE) {
        w.advance(MINUTE);
        await w.renewJobLeases();
        await w.sweep();
      }
    },
  },
  clock_back: {
    startup: true,
    run: async (w) => {
      await w.crash();
      w.advance(-HOUR);
      await w.start();
    },
  },
  clock_jump: {
    startup: true,
    longGap: true,
    run: async (w) => {
      await w.stop();
      w.advance(3 * HOUR);
      await w.start();
    },
  },
  ...Object.fromEntries(
    WRITE_FAILURES.map((point) => [
      `write_failure ${point}`,
      {
        startup: true,
        run: async (w: World) => {
          await w.crash();
          const before = await dump(w.db);
          await failWrites(w.db, point);
          expect(injectedWriteFailure(await w.start().catch((error: unknown) => error))).toBe(true);
          await allowWrites(w.db);
          expect(await dump(w.db)).toEqual(before);
          await w.crash();
          await w.start();
        },
      },
    ]),
  ),
};

const UNCHANGED: readonly Fixture[] = [
  "queued",
  "paused",
  "awaiting_input",
  "awaiting_merge_help",
  "manual",
  "failed",
  "completed",
  "merged",
  "cancelled",
];
const REVERIFIERS: readonly Fixture[] = [
  "verifying_candidate",
  "verifying_leased",
  "verifying_rejected",
];
const KEEP_PLACE: readonly Fixture[] = ["merge_queue", "merge_inflight"];
const WAITERS: readonly Fixture[] = ["parked_wait", "transient_retry"];

async function itemJobs(w: World, id: string): Promise<Job[]> {
  return (await listJobs(w.db)).filter((job) => (job.payload as { itemId?: string }).itemId === id);
}

function live(jobs: Job[]): Job[] {
  return jobs.filter((job) => job.status === "pending" || job.status === "running");
}

async function expectations(
  w: World,
  entry: Entry,
  initial: Map<Fixture, InitialFacts>,
): Promise<void> {
  for (const id of UNCHANGED) {
    const held = (facts: Awaited<ReturnType<typeof factsOf>>) =>
      facts.state === "awaiting_input" ? { ...facts, runStatus: "released" } : facts;
    expect([id, held(await factsOf(w.db, id))]).toEqual([id, held(initial.get(id)!.facts)]);
  }
  for (const id of REVERIFIERS) {
    const jobs = live(await itemJobs(w, id)).filter((job) => job.status === "pending");
    expect([id, jobs.filter((job) => AGENT_QUEUES.includes(job.queue))]).toEqual([id, []]);
    expect([id, (await factsOf(w.db, id)).state]).not.toEqual([id, "merge_queue"]);
  }
  expect((await factsOf(w.db, "verifying_rejected")).acceptedHead).toBeNull();
  expect(
    (await itemJobs(w, "verifying_rejected")).some((job) => job.queue === JOB_KIND.merge),
  ).toBe(false);
  for (const id of KEEP_PLACE) {
    const facts = await factsOf(w.db, id);
    expect([id, facts.state, facts.mergeCall]).toEqual([
      id,
      "merge_queue",
      id === "merge_inflight",
    ]);
    const merge = live(await itemJobs(w, id)).filter((job) => job.queue === JOB_KIND.merge);
    expect([id, merge.map((job) => job.id)]).toEqual([id, initial.get(id)!.jobIds]);
    expect((await itemJobs(w, id)).some((job) => job.queue === JOB_KIND.reverify)).toBe(false);
  }
  for (const id of WAITERS) {
    const jobs = live(await itemJobs(w, id));
    expect([id, jobs.map((job) => [job.id, job.status, job.payload])]).toEqual([
      id,
      initial.get(id)!.jobs.map((job) => [job.id, "pending", job.payload]),
    ]);
    expect((await factsOf(w.db, id)).recoveryAttempts).toBe(0);
  }
  if (!entry.longGap) expect((await factsOf(w.db, "running_leased")).recoveryAttempts).toBe(0);
  const resumed = await factsOf(w.db, "running_resumed");
  if (entry.longGap || entry.graceful) {
    expect(resumed.restartHold).toBe(false);
    expect(resumed.liveJobs.filter((job) => job.endsWith(":pending"))).toEqual([
      "run.resume:pending",
    ]);
  } else if (entry.startup) {
    expect(resumed.restartHold).toBe(true);
    expect(resumed.liveJobs).toEqual(["item.ask:pending"]);
  } else expect(resumed.state).toBe("running");
}

type InitialFacts = { facts: Awaited<ReturnType<typeof factsOf>>; jobs: Job[]; jobIds: number[] };

/* Invariant: Somebody carries every running step on, and the steps give a slot to the same work as the states do. */
async function stepsAgree(w: World, settled: boolean): Promise<void> {
  // Why: The process that still works renews its leases, and settling only moves the clock.
  await w.renewJobLeases();
  const lives = await w.db.run((q) => stepLifeSteps(q, FIXTURES, w.now));
  const rows = await w.db.orm
    .select({ id: pgSchema.workItem.id, state: pgSchema.workItem.state })
    .from(pgSchema.workItem);
  const said = rows.map(({ id, state }) => {
    const life = lives.get(id)!;
    const running = life.state === "running" ? life.step : null;
    const none = { liveRun: false, liveJob: false };
    const facts = { life: lifeOf(state as WorkItemState), running, ...none };
    return {
      id,
      lives: !settled || facts.life !== "open" || running === null || stepLives(life),
      slot: holdsSlot({ ...facts, waitsForTurn: waitsForTurn(life) }),
      expected: holdsExecution({ state: state as WorkItemState, ...none }),
    };
  });
  expect(said).toEqual(said.map((row) => ({ ...row, lives: true, slot: row.expected })));
}

describe("every combined state through every recovery entry", () => {
  for (const [name, entry] of Object.entries(ENTRIES))
    test(name, async () => {
      const w = await World.seeded(FIXTURES);
      try {
        expect(await violations(w.db, w.now)).toEqual([]);
        await stepsAgree(w, false);
        const initial = new Map<Fixture, InitialFacts>();
        for (const id of FIXTURES) {
          const jobs = live(await itemJobs(w, id));
          const merge = jobs.filter((job) => job.queue === JOB_KIND.merge).map((job) => job.id);
          initial.set(id, { facts: await factsOf(w.db, id), jobs, jobIds: merge });
        }
        await entry.run(w);
        expect(await violations(w.db, w.now)).toEqual([]);
        await expectations(w, entry, initial);
        await stepsAgree(w, false);
        await w.settle();
        expect(await violations(w.db, w.now)).toEqual([]);
        await expectations(w, entry, initial);
        await stepsAgree(w, true);
      } finally {
        await w.close();
      }
    });
});

test("startup preserves one pending orphan resume without consuming another recovery", async () => {
  const w = await World.seeded(["recovering"]);
  try {
    const before = live(await itemJobs(w, "recovering"));
    expect(before).toHaveLength(1);
    for (const delay of [0, MINUTE, HOUR]) {
      await w.crash();
      w.advance(delay);
      await w.start();
      expect(live(await itemJobs(w, "recovering"))).toEqual(before);
      expect((await factsOf(w.db, "recovering")).recoveryAttempts).toBe(0);
      expect(await violations(w.db, w.now)).toEqual([]);
    }
  } finally {
    await w.close();
  }
});

test("orphan recovery sends an unconfirmed merge back to the lane exactly once", async () => {
  const w = await World.seeded(["merge_inflight"]);
  try {
    await w.db.orm
      .update(pgSchema.job)
      .set({ status: "dead", lastError: "attempts exhausted", finishedAt: w.now })
      .where(eq(pgSchema.job.queue, JOB_KIND.merge));
    await w.settle();
    const check = async () => {
      expect(await factsOf(w.db, "merge_inflight")).toMatchObject({
        state: "merge_queue",
        mergeCall: true,
        acceptedHead: "head",
      });
      const jobs = live(await itemJobs(w, "merge_inflight"));
      expect(jobs).toHaveLength(1);
      expect(jobs[0]).toMatchObject({
        queue: JOB_KIND.merge,
        payload: { itemId: "merge_inflight", head: "head", mergeCallInFlight: true },
      });
      expect(await violations(w.db, w.now)).toEqual([]);
      return jobs[0]!.id;
    };
    const recovered = await check();
    await w.crash();
    await w.start();
    await w.settle();
    expect(await check()).toBe(recovered);
  } finally {
    await w.close();
  }
});

test("a second startup after the retry window keeps the first unclaimed resume", async () => {
  const w = await World.seeded(["running"]);
  try {
    await w.start();
    const pending = live(await itemJobs(w, "running")).filter((j) => j.queue === JOB_KIND.resume);
    expect(pending).toHaveLength(1);
    w.advance(HOUR);
    await w.start();
    expect(live(await itemJobs(w, "running")).filter((j) => j.queue === JOB_KIND.resume)).toEqual(
      pending,
    );
  } finally {
    await w.close();
  }
});

test.each(["recovering", "verifying_candidate", "merge_inflight", "merge_queue"] as const)(
  "competing sweeps leave one continuation for %s",
  async (id) => {
    const w = await World.seeded([id]);
    try {
      await w.db.orm.update(pgSchema.job).set({ status: "dead", finishedAt: w.now });
      w.advance(HOUR);
      const recovered = await Promise.all([pickUpWork(w.db, w.now), pickUpWork(w.db, w.now + 1)]);
      expect(recovered.flat()).toEqual([id]);
      expect(live(await itemJobs(w, id))).toHaveLength(1);
      expect(await violations(w.db, w.now)).toEqual([]);
    } finally {
      await w.close();
    }
  },
);

test.each(["running", "recovering", "verifying_candidate", "merge_queue"] as const)(
  "the next check finds %s whose execution, job and wait are all gone",
  async (id) => {
    const w = await World.seeded([id]);
    try {
      const lives = async () => {
        const life = (await w.db.run((q) => stepLifeSteps(q, [id], w.now))).get(id)!;
        expect(life.step).not.toBeNull();
        return stepLives(life);
      };
      const { execution, job, waitRecord } = pgSchema;
      await w.db.orm.update(job).set({ status: "dead", finishedAt: w.now });
      await w.db.orm.delete(waitRecord);
      await w.db.orm.update(execution).set({ state: "done", result: {}, endedAt: w.now });
      w.advance(HOUR);
      expect(await lives()).toBe(false);
      expect(await pickUpWork(w.db, w.now)).toEqual([id]);
      expect(await lives()).toBe(true);
      expect(await violations(w.db, w.now)).toEqual([]);
    } finally {
      await w.close();
    }
  },
);

test.each(["version", "run"] as const)(
  "a pending orphan resume for an obsolete %s cannot block startup",
  async (stale) => {
    const w = await World.seeded(["recovering"]);
    try {
      const [old] = live(await itemJobs(w, "recovering"));
      const obsolete =
        stale === "version"
          ? { itemVersion: -1 }
          : { payload: { ...(old!.payload as object), runId: "old" } };
      await w.db.orm.update(pgSchema.job).set(obsolete).where(eq(pgSchema.job.id, old!.id));
      await w.start();
      const replacement = live(await itemJobs(w, "recovering")).filter((j) => j.id !== old!.id);
      expect(replacement).toHaveLength(1);
      expect(replacement[0]?.payload).toMatchObject({ reason: "process_restart" });
    } finally {
      await w.close();
    }
  },
);

test("a failed merge recovery write leaves the lane and accepted head intact for retry", async () => {
  const id = "merge_queue";
  const w = await World.seeded([id]);
  try {
    await w.db.orm.update(pgSchema.job).set({ status: "dead", finishedAt: w.now });
    w.advance(HOUR);
    const before = await dump(w.db);
    await failWrites(w.db, "AFTER INSERT ON job");
    const lines: string[] = [];
    const restore = setJournalSink((line) => lines.push(line));
    try {
      expect(await pickUpWork(w.db, w.now)).toEqual([]);
    } finally {
      restore();
      await allowWrites(w.db);
    }
    expect(
      lines.filter((line) => line.includes(id) && line.includes("injected write failure")),
    ).toHaveLength(1);
    expect(await dump(w.db)).toEqual(before);
    expect(await pickUpWork(w.db, w.now)).toEqual([id]);
    expect(await factsOf(w.db, id)).toMatchObject({
      state: "merge_queue",
      acceptedHead: "head",
      liveJobs: [JOB_KIND.merge + ":pending"],
    });
    expect(live(await itemJobs(w, id))[0]?.payload).toMatchObject({ head: "head" });
  } finally {
    await w.close();
  }
});
