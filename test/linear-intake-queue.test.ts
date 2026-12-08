import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { asc, count, eq, sql } from "drizzle-orm";
import { RunnerSlotsBusyError, systemClock } from "../src/core";
import { JobLoop, OutboxDispatcher, setJournalSink, type Db } from "../src/db";
import {
  INTAKE_RETRY_MS,
  createFakeTracker,
  createInboxStore,
  createIntakeQueue,
  createLinearIntake,
  createLinearLedger,
  intakePollMs,
  wakeIntakeOnInsert,
  LinearRateLimitError,
  LinearForeignInstallationError,
  type AcceptedLinearEvent,
  type TrackerAdapter,
} from "../src/linear";
import { attachOrchestrator } from "../src/loop";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";

function created(n: number, receivedAt = 1): AcceptedLinearEvent {
  return {
    dedupeKey: `session:s${n}:created`,
    deliveryId: `delivery-${n}`,
    source: "webhook",
    action: "created",
    sessionId: `s${n}`,
    issueId: `issue-${n}`,
    activityId: null,
    body: null,
    signal: null,
    updatedAtMs: receivedAt,
    payload: JSON.stringify({ agentSession: { creatorId: "human" } }),
  };
}

async function unhandled(db: Db): Promise<number> {
  const [row] = await db.run((q) =>
    q.all(q.orm.select({ n: count() }).from(q.t.inboxEvent).where(eq(q.t.inboxEvent.handled, 0))),
  );
  return row!.n;
}

async function inboxRow(db: Db, sessionId: string) {
  return (await db.run((q) =>
    q.one(
      q.orm
        .select({
          attempts: q.t.inboxEvent.attempts,
          nextAttemptAt: q.t.inboxEvent.nextAttemptAt,
          lastError: q.t.inboxEvent.lastError,
        })
        .from(q.t.inboxEvent)
        .where(eq(q.t.inboxEvent.sessionId, sessionId)),
    ),
  ))!;
}

test("a burst of 20 sessions while every runner slot is busy and Linear rate-limits is queued six at a time", async () => {
  const home = tempHome();
  const root = join(home, "paws");
  mkdirSync(root);
  const { db, close } = await tempStore();
  let clock = Date.parse("2026-10-22T03:55:00Z");
  const ledger = createLinearLedger({ now: () => clock, random: () => 0, log: () => {} });
  const fake = createFakeTracker(
    Array.from({ length: 20 }, (_, n) => ({
      linearIssueId: `issue-${n}`,
      identifier: `PAS-${n}`,
      title: `Burst ${n}`,
      description: null,
      subIssues: [],
    })),
  );
  // Linear answers 50 requests, then rate-limits for a minute.
  let requests = 0;
  let limitedUntil = 0;
  let rateLimited = 0;
  const tracker = new Proxy(fake, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key);
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        if (limitedUntil !== 0 && clock >= limitedUntil) {
          requests = 0;
          limitedUntil = 0;
        }
        requests += 1;
        if (requests > 50) {
          if (limitedUntil === 0) limitedUntil = clock + 60_000;
          rateLimited += 1;
          throw ledger.limited(
            "intake",
            new LinearRateLimitError(limitedUntil - clock, {
              requestsRemaining: 0,
              requestsLimit: 50,
              requestsResetMs: limitedUntil,
              complexityRemaining: null,
              complexityLimit: null,
              complexityResetMs: null,
              complexity: null,
            }),
          );
        }
        return value.apply(target, args);
      };
    },
  }) as TrackerAdapter;
  const remote = () => async () => {
    throw new RunnerSlotsBusyError();
  };
  const jobs = new JobLoop(db, systemClock);
  const outbox = new OutboxDispatcher(db, systemClock);
  const orchestrator = attachOrchestrator({
    store: db,
    jobs,
    outbox,
    home,
    pawsRoot: root,
    tracker,
    linearTaskModes: true,
    launch: () => {
      throw new Error("Remote execution must not launch a local agent");
    },
    remoteExecution: {
      slotFree: async () => false,
      agentForSession: remote,
      agentForItem: remote,
    },
  });
  const store = createInboxStore(db);
  let active = 0;
  let mostActive = 0;
  const { onEvent, queue } = createLinearIntake({
    store,
    tracker,
    signal: new AbortController().signal,
    ledger,
    now: () => clock,
    log: () => {},
    followUp: async (event) => {
      active += 1;
      mostActive = Math.max(mostActive, active);
      try {
        await Bun.sleep(2);
        return await orchestrator.onLinearEvent(event);
      } finally {
        active -= 1;
      }
    },
  });
  try {
    for (let n = 0; n < 20; n++) {
      const event = created(n, clock + n * 40);
      await store.commit(event);
      queue.arrive(event);
    }
    for (let round = 0; round < 20 && (await unhandled(db)) > 0; round++) {
      await queue.idle();
      if ((await unhandled(db)) === 0) break;
      clock += 60_000;
      queue.wake();
    }
    await queue.idle();
    const items = await db.run((q) =>
      q.all(
        q.orm
          .select({ state: q.t.workItem.state })
          .from(q.t.workItem)
          .orderBy(asc(q.t.workItem.linearIssueId)),
      ),
    );
    expect({
      unhandled: await unhandled(db),
      items: items.length,
      states: [...new Set(items.map((item) => item.state))],
      errors: fake.progress.filter((update) => update.kind === "error"),
      questions: fake.questions,
      mostActive,
      rateLimited: rateLimited > 0,
    }).toEqual({
      unhandled: 0,
      items: 20,
      states: ["queued"],
      errors: [],
      questions: [],
      mostActive: 6,
      rateLimited: true,
    });
  } finally {
    await queue.stop();
    await onEvent.close();
    await orchestrator.shutdown().catch(() => undefined);
    await outbox.idle();
    await close();
  }
}, 20_000);

test("a session that keeps failing retries on its own schedule while later sessions are admitted", async () => {
  const { db, close } = await tempStore();
  const store = createInboxStore(db);
  let clock = 1_000_000;
  const delivered: string[] = [];
  const queue = createIntakeQueue({
    store,
    now: () => clock,
    log: () => {},
    arrive: async () => true,
    deliver: async (event) => {
      delivered.push(event.sessionId!);
      if (event.sessionId === "s0") throw new Error("Linear is unreachable for this session");
    },
  });
  const failing = () => inboxRow(db, "s0");
  try {
    await store.commit(created(0));
    await store.commit(created(1));
    queue.wake();
    await queue.idle();
    const waits: number[] = [];
    for (let n = 2; n < 8; n++) {
      const due = (await failing()).nextAttemptAt!;
      waits.push(due - clock);
      // Not due yet: a wake admits the newer session and leaves the failing one alone.
      clock = due - 1;
      await store.commit(created(n));
      queue.wake();
      await queue.idle();
      clock = due;
      queue.wake();
      await queue.idle();
    }
    expect({
      waits,
      attempts: (await failing()).attempts,
      lastError: (await failing()).lastError,
      delivered,
      unhandled: await db.run((q) =>
        q.all(
          q.orm
            .select({ sessionId: q.t.inboxEvent.sessionId })
            .from(q.t.inboxEvent)
            .where(eq(q.t.inboxEvent.handled, 0)),
        ),
      ),
    }).toEqual({
      waits: [30_000, 60_000, 120_000, 300_000, 600_000, 600_000],
      attempts: 7,
      lastError: "Linear is unreachable for this session",
      delivered: [
        "s0",
        "s1",
        "s2",
        "s0",
        "s3",
        "s0",
        "s4",
        "s0",
        "s5",
        "s0",
        "s6",
        "s0",
        "s7",
        "s0",
      ],
      unhandled: [{ sessionId: "s0" }],
    });
    expect(INTAKE_RETRY_MS).toEqual([5_000, 15_000, 30_000, 60_000, 120_000, 300_000, 600_000]);
  } finally {
    await queue.stop();
    await close();
  }
});

test("a session of another installation is skipped once, an unreadable one is retried and ours is processed", async () => {
  const { db, close } = await tempStore();
  const store = createInboxStore(db);
  let clock = 1_000_000;
  const delivered: string[] = [];
  const logs: string[] = [];
  const queue = createIntakeQueue({
    store,
    now: () => clock,
    log: (line) => logs.push(line),
    arrive: async () => true,
    deliver: async (event) => {
      delivered.push(event.sessionId!);
      if (event.sessionId === "s0") throw new LinearForeignInstallationError("s0");
      if (event.sessionId === "s1")
        throw new Error("Linear returned incomplete installation access.");
    },
  });
  try {
    for (const n of [0, 1, 2]) await store.commit(created(n));
    queue.wake();
    await queue.idle();
    clock += INTAKE_RETRY_MS[0]!;
    queue.wake();
    await queue.idle();
    expect({
      delivered: delivered.toSorted(),
      skipped: logs.filter((line) => line.includes("another installation")),
      foreign: (await inboxRow(db, "s0")).attempts,
      unreadable: (await inboxRow(db, "s1")).attempts,
      unhandled: await unhandled(db),
    }).toEqual({
      delivered: ["s0", "s1", "s1", "s2"],
      skipped: ["linear session s0 belongs to another installation; skipped"],
      foreign: 0,
      unreadable: 2,
      unhandled: 1,
    });
  } finally {
    await queue.stop();
    await close();
  }
});

test("the queue starts nothing during a Linear rate-limit hold and resumes after it", async () => {
  const { db, close } = await tempStore();
  const store = createInboxStore(db);
  let clock = 1_000_000;
  const ledger = createLinearLedger({ now: () => clock, random: () => 0, log: () => {} });
  const delivered: string[] = [];
  const queue = createIntakeQueue({
    store,
    ledger,
    now: () => clock,
    log: () => {},
    arrive: async () => true,
    deliver: async (event) => {
      delivered.push(event.sessionId!);
    },
  });
  try {
    ledger.limited(
      "poller",
      new LinearRateLimitError(30_000, {
        requestsRemaining: 0,
        requestsLimit: 5000,
        requestsResetMs: clock + 30_000,
        complexityRemaining: null,
        complexityLimit: null,
        complexityResetMs: null,
        complexity: null,
      }),
    );
    await store.commit(created(0));
    queue.wake();
    await queue.idle();
    const held = [...delivered];
    clock += 31_000;
    queue.wake();
    await queue.idle();
    expect({ held, delivered }).toEqual({ held: [], delivered: ["s0"] });
  } finally {
    await queue.stop();
    await close();
  }
});

test("a rate limit that asks for no wait still does not restart the intake at once", async () => {
  const { db, close } = await tempStore();
  const store = createInboxStore(db);
  const clock = 1_000_000;
  let attempts = 0;
  const queue = createIntakeQueue({
    store,
    now: () => clock,
    log: () => {},
    arrive: async () => true,
    deliver: async () => {
      attempts += 1;
      if (attempts > 3) throw new Error("restarted in a loop");
      throw new LinearRateLimitError(0, {
        requestsRemaining: 0,
        requestsLimit: 5000,
        requestsResetMs: clock,
        complexityRemaining: null,
        complexityLimit: null,
        complexityResetMs: null,
        complexity: null,
      });
    },
  });
  try {
    await store.commit(created(0));
    queue.wake();
    await queue.idle();
    const row = await inboxRow(db, "s0");
    expect({ attempts, counted: row.attempts, wait: row.nextAttemptAt! - clock }).toEqual({
      attempts: 1,
      counted: 0,
      wait: INTAKE_RETRY_MS[0],
    });
  } finally {
    await queue.stop();
    await close();
  }
});

test("every arrival posts its first activity at once while every intake slot is busy", async () => {
  const { db, close } = await tempStore();
  const store = createInboxStore(db);
  const fake = createFakeTracker([]);
  let release = () => {};
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started: string[] = [];
  const { onEvent, queue } = createLinearIntake({
    store,
    tracker: fake,
    signal: new AbortController().signal,
    log: () => {},
    followUp: async (event) => {
      started.push(event.sessionId!);
      await blocked;
    },
  });
  try {
    for (let n = 0; n < 9; n++) {
      const event = created(n);
      await store.commit(event);
      queue.arrive(event);
    }
    while (started.length < 6) await Bun.sleep(1);
    const acknowledged = fake.progress
      .filter((update) => update.body === "Picked up this issue.")
      .map((update) => update.sessionId);
    const whileBusy = [...started];
    release();
    await queue.idle();
    expect({ acknowledged, whileBusy, started, unhandled: await unhandled(db) }).toEqual({
      acknowledged: ["s0", "s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8"],
      whileBusy: ["s0", "s1", "s2", "s3", "s4", "s5"],
      started: ["s0", "s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8"],
      unhandled: 0,
    });
  } finally {
    release();
    await queue.stop();
    await onEvent.close();
    await close();
  }
});

test("the intake backstop is 10 s on Postgres and 1 s on SQLite", async () => {
  const { db, close } = await tempStore();
  expect(intakePollMs(db)).toBe(10_000);
  const sqlite = { orm: { $client: new Database(":memory:") } } as unknown as Db;
  expect(intakePollMs(sqlite)).toBe(1_000);
  await close();
});

async function until(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !check(); attempt++) await Bun.sleep(10);
}

test("an inbox event inserted by raw SQL while the queue sleeps is taken without waiting for the poll", async () => {
  const { db, close } = await tempStore();
  const delivered: string[] = [];
  const queue = createIntakeQueue({
    store: createInboxStore(db),
    arrive: async () => {},
    deliver: async (event) => {
      delivered.push(event.dedupeKey);
    },
    pollMs: 60_000,
    log: () => {},
  });
  let wakes = 0;
  const unlisten = wakeIntakeOnInsert(db, {
    ...queue,
    wake: () => {
      wakes += 1;
      queue.wake();
    },
  });
  try {
    await until(() => wakes > 0);
    await queue.idle();
    expect(delivered).toEqual([]);
    const event = created(1);
    await db.orm.execute(
      sql`insert into inbox_event (dedupe_key, source, action, session_id, issue_id, updated_at_ms, payload, received_at)
        values (${event.dedupeKey}, 'webhook', 'created', ${event.sessionId}, ${event.issueId}, 1, ${event.payload}::jsonb, ${Date.now()})`,
    );
    await until(() => delivered.length > 0);
    expect(delivered).toEqual([event.dedupeKey]);
  } finally {
    await unlisten();
    await queue.stop();
    await close();
  }
});

test("an arrival whose Linear call times out is journalled, leaves Paws running and is retried by catch-up", async () => {
  const { db, close } = await tempStore();
  const store = createInboxStore(db);
  const journalled: string[] = [];
  const restore = setJournalSink((line) => journalled.push(line));
  const escaped: unknown[] = [];
  const onUnhandled = (error: unknown) => escaped.push(error);
  process.on("unhandledRejection", onUnhandled);
  const delivered: string[] = [];
  const queue = createIntakeQueue({
    store,
    log: () => {},
    arrive: async () => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    },
    deliver: async (event) => {
      delivered.push(event.sessionId!);
    },
  });
  try {
    const event = created(0);
    await store.commit(event);
    queue.arrive(event);
    await queue.idle();
    queue.wake();
    await queue.idle();
    expect({
      escaped,
      journalled: journalled.filter((line) => line.includes("The operation timed out.")),
      delivered,
      unhandled: await unhandled(db),
    }).toEqual({
      escaped: [],
      journalled: [
        "catch item=none operation=intake-queue.arrive.then error=The operation timed out.",
      ],
      delivered: ["s0"],
      unhandled: 0,
    });
  } finally {
    process.off("unhandledRejection", onUnhandled);
    restore();
    await queue.stop();
    await close();
  }
});
