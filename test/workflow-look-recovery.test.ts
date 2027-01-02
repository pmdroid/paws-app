import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { EXECUTION_QUEUE, PG_MIGRATIONS_FOLDER, pgSchema } from "../src/db";
import { dying } from "./stopping-store";
import { waitFor } from "./wait-for";
import { plan, ticket, workflowWorld, type WorkflowWorld } from "./workflow-files-world";
import {
  callsOf,
  fileOf,
  HOUR,
  installedDeploys,
  live,
  look,
  MINUTE,
  shipsAs,
  watches,
  type Calls,
  type Say,
} from "./workflow-look-world";
import { allowWrites, failWrites } from "./workflow-world";

const LEASE = 30_000;
const never = () => new Promise<never>(() => {});
const broken = () => {
  throw new Error("The connection broke");
};
const refused = (paws: Say) => {
  throw paws.problem("refused", {});
};

/* Invariant: Each state that a step can be in when its control plane goes away, with what the step does in each of its calls.
 * `calls` and `state` are where it ends, and `late` is that after three hours.
 */
const STATES = {
  "working-first": { does: [never, () => live], calls: 2, state: "done", late: 1 },
  "working-look": {
    does: [() => look(5_000), never, () => live],
    calls: 3,
    state: "done",
    late: 2,
  },
  "look-waits": { does: [() => look(10 * MINUTE), () => live], calls: 2, state: "done", late: 1 },
  "look-is-due": { does: [() => look(10_000), () => live], calls: 2, state: "done", late: 1 },
  "error-waits": { does: [broken, () => live], calls: 2, state: "done", late: 1 },
  "setup-before": { does: [() => live], calls: 1, state: "done", late: null },
  "setup-between": { does: [() => look(5_000), () => live], calls: 2, state: "done", late: null },
  problem: { does: [refused], calls: 1, state: "failed", late: null },
  "ship-works": { does: [never], calls: 1, state: "unclear", late: null },
  "ship-waits": { does: [() => live], calls: 1, state: "done", late: null },
} as const;
type Name = keyof typeof STATES;
const NAMES = Object.keys(STATES) as Name[];
const PLUGIN: Partial<Record<Name, string>> = { "setup-before": "unset", "setup-between": "gone" };

/* Why: Ten workflows start at once here, and on a busy machine with a real database that takes longer than the usual five seconds. */
const soon = (ready: () => boolean | Promise<boolean>) => waitFor(ready, { timeoutMs: 20_000 });

/* Why: One workflow for each state, and one ticket starts them all. */
async function world() {
  const w = await workflowWorld({});
  const calls = Object.fromEntries(NAMES.map((name) => [name, STATES[name].does])) as Calls;
  const seen = callsOf(calls);
  const [ready, unset, gone] = ["deploys", "unset", "gone"].map((name) =>
    installedDeploys(seen.call, { name, unset: name === "unset" }),
  );
  w.plugins.push(ready!.installed, unset!.installed, gone!.installed);
  w.repository.files = Object.fromEntries(
    NAMES.map((name) => [
      `support/${name}`,
      fileOf(...(name.startsWith("ship") ? shipsAs(name) : [watches(name, PLUGIN[name])])),
    ]),
  );
  w.repository.commit = "c2";
  await w.first.service.read();
  const began = w.clock.now();
  await w.start("pylon", "ticket", ticket());

  const all = async () => {
    const runs = await Promise.all((await w.runs()).map(({ id }) => w.run(id)));
    return new Map(runs.flatMap((run) => Object.keys(run.steps).map((id) => [id, run] as const)));
  };
  const stepOf = async (name: Name) => (await all()).get(name)!.steps[name]!;
  const executionOf = async (name: Name) =>
    (await w.executions()).find(({ key }) => key.endsWith(`:${name}`)) ?? null;
  const approve = async (name: Name) =>
    expect(await w.decide("ok", "go", plan, { id: (await all()).get(name)!.id })).toBe("saved");

  const closing = new AbortController();
  let idle = 0;
  const weak: { stopNow(): void; drained: Promise<unknown> }[] = [];
  /* Invariant: A control plane that can die or stop in the middle of a call. */
  async function takes() {
    const { db, stopNow } = dying(w.db, Infinity);
    const plane = await w.plane(`weak-${weak.length}`, db, closing.signal);
    const drained = plane.drain().then(() => void idle++);
    weak.push({ stopNow, drained });
  }
  const until = (name: Name, count: number) => soon(() => seen.count(name) >= count);

  await takes();
  await takes();
  const asks = async (name: Name) => (await all()).get(name)!.steps.ok!.state === "asking";
  await soon(async () => (await asks("ship-works")) && (await asks("ship-waits")));
  await until("problem", 1);
  await soon(async () => (await stepOf("problem")).state === "failed");
  for (const name of ["working-first", "look-waits", "look-is-due", "error-waits"] as const)
    await until(name, 1);
  await soon(async () => (await executionOf("error-waits"))!.errors === 1);
  await approve("ship-works");
  await takes();
  await until("ship-works", 1);
  w.plugins.splice(w.plugins.indexOf(gone!.installed), 1);
  w.clock.advance(5_000);
  await takes();
  await takes();
  await until("working-look", 2);
  await soon(async () => (await executionOf("setup-between"))!.setupSince !== null);
  /* Why: The others hang in a call, so nobody takes what comes now. */
  await soon(() => idle === 2);
  w.clock.advance(5_000);
  await approve("ship-waits");

  return {
    ...{ w, seen, began, stepOf, executionOf },
    die: () => weak.forEach(({ stopNow }) => stopNow()),
    async stop() {
      closing.abort(new Error("Paws stops."));
      await Promise.all(weak.map(({ drained }) => drained));
    },
    async setUp() {
      await unset!.configure(w);
      w.plugins.push(gone!.installed);
    },
  };
}
type Matrix = Awaited<ReturnType<typeof world>>;

const start = async (w: WorkflowWorld, name = "next") => void (await w.plane(name));
const WRITES = ["execution", "workflow_step", "workflow_run"];
const ENTRIES: Readonly<Record<string, (m: Matrix) => Promise<unknown>>> = {
  async crash({ w, die }) {
    die();
    w.clock.advance(LEASE);
    await start(w);
  },
  async sigterm({ w, stop }) {
    await stop();
    await start(w);
  },
  async repeated_startup({ w, die }) {
    die();
    for (let count = 0; count < 3; count++) {
      w.clock.advance(MINUTE);
      await start(w, `start-${count}`);
    }
  },
  async clock_back({ w, die }) {
    die();
    Object.assign(w.clock, { wallMs: w.clock.now() - HOUR });
    await start(w);
  },
  async clock_jump({ w, stop }) {
    await stop();
    w.clock.advance(3 * HOUR);
    await start(w);
  },
  async lost_jobs({ w, die }) {
    die();
    await w.db.run((q) =>
      q.exec(
        q.orm
          .update(pgSchema.job)
          .set({ status: "dead", lockedBy: null, lockedUntil: null, finishedAt: w.clock.now() })
          .where(eq(pgSchema.job.queue, EXECUTION_QUEUE)),
      ),
    );
    await start(w);
  },
  ...Object.fromEntries(
    WRITES.map((table) => [
      `write_failure ${table}`,
      async ({ w, die }: Matrix) => {
        die();
        w.clock.advance(LEASE);
        await failWrites(w.db, `BEFORE UPDATE ON ${table}`);
        await w.drain().catch(() => null);
        await allowWrites(w.db);
        await start(w);
      },
    ]),
  ),
};

describe("every state of a step through every recovery entry", () => {
  for (const [entry, enter] of Object.entries(ENTRIES))
    test(
      entry,
      async () => {
        const m = await world();
        const { w, seen, stepOf, executionOf, began } = m;
        try {
          await enter(m);
          await w.drain();
          /* Invariant: No recovery calls a step whose plugin isn't there. */
          expect((await stepOf("setup-before")).state).toBe("ready");
          expect([seen.count("setup-before"), seen.count("setup-between")]).toEqual([0, 1]);
          await m.setUp();
          const over = async () =>
            (await w.runs()).every(({ state }) => state === "done" || state === "stopped");
          for (let turn = 0; turn < 12 && !(await over()); turn++) {
            await w.first.service.repair();
            await w.drain();
            w.clock.advance(10 * MINUTE);
          }
          await w.drain();
          const late = entry === "clock_jump";
          for (const name of NAMES) {
            const { calls, state, late: ended } = STATES[name];
            const wanted = late && ended !== null ? [ended, "failed"] : [calls, state];
            expect([name, seen.count(name), (await stepOf(name)).state]).toEqual([
              name,
              ...wanted,
            ] as never);
            const { endsBy } = (await executionOf(name))!;
            if (!name.startsWith("ship") && !name.startsWith("setup"))
              expect([name, endsBy]).toEqual([name, began + HOUR]);
          }
          if (late) expect((await stepOf("look-waits")).reason).toBe("It took too long.");
        } finally {
          await w.close();
        }
      },
      60_000,
    );
});

test("a restart after any saved step of a look and of a problem goes on, and the end stays", async () => {
  const w = await workflowWorld({});
  try {
    const seen = callsOf({ watch: [() => look(MINUTE), () => live], bad: [refused] });
    w.plugins.push(installedDeploys(seen.call).installed);
    w.repository.files = { "support/two": fileOf(watches("watch"), watches("bad")) };
    await w.first.service.read();
    let at = 0;
    for (let stopped = true; stopped; at++) {
      const [id] = await w.start("pylon", "ticket", ticket("storefront", {}, `t${at}`));
      const { db, orStopped } = dying(w.db, at);
      const weak = await orStopped(w.plane(`weak-${at}`, db));
      stopped = weak === "stopped" || (await orStopped(weak.drain())) === "stopped";
      w.clock.advance(MINUTE);
      await w.drainTries(async () => (await w.look(id)).state === "stopped");
      expect((await w.look(id)).steps).toEqual({ watch: "done", bad: "failed" });
      const [watch] = (await w.executions()).filter(({ key }) => key.endsWith(`${id}:watch`));
      expect(watch!.endsBy! - watch!.createdAt).toBeLessThan(HOUR + 3 * MINUTE);
    }
    expect(at).toBeGreaterThan(6);
  } finally {
    await w.close();
  }
}, 180_000);

test("work that runs while a live database gets its new columns goes on", async () => {
  const w = await workflowWorld({});
  try {
    const seen = callsOf({ held: [never, () => live], broke: [broken, () => live], ship: [never] });
    w.plugins.push(installedDeploys(seen.call).installed);
    w.repository.files = {
      "support/old": fileOf(watches("held"), watches("broke"), ...shipsAs("ship")),
    };
    await w.first.service.read();
    await w.start("pylon", "ticket", ticket());
    const { db, stopNow } = dying(w.db, Infinity);
    const takes = async (name: string) => void (await w.plane(name, db)).drain();
    await takes("weak-1");
    await takes("weak-2");
    await waitFor(async () => (await w.look()).steps.ok === "asking");
    expect(await w.decide("ok", "go", plan)).toBe("saved");
    await takes("weak-3");
    await waitFor(() => seen.keys.length === 3);
    await waitFor(async () => (await w.executions()).some(({ errors }) => errors === 1));
    stopNow();

    const statements = (file: string) =>
      readFileSync(join(PG_MIGRATIONS_FOLDER, file), "utf8").split("--> statement-breakpoint");
    const later = statements("0266_status_places.sql").filter((one) =>
      /TRIGGER (?:execution|workflow_step)_status_changed/.test(one),
    );
    expect(later).toHaveLength(2);
    const before = [
      "DROP TRIGGER execution_status_changed ON execution",
      "DROP TRIGGER workflow_step_status_changed ON workflow_step",
      "DROP INDEX workflow_step_ready",
      "ALTER TABLE execution DROP COLUMN ends_by, DROP COLUMN looks_at, DROP COLUMN setup_since",
      "ALTER TABLE workflow_step DROP COLUMN setup_since",
    ];
    for (const one of [...before, ...statements("0265_step_looks.sql"), ...later])
      await w.db.orm.execute(sql.raw(one));
    expect((await w.executions()).map(({ endsBy }) => endsBy)).not.toContain(w.clock.now() + HOUR);

    w.clock.advance(MINUTE);
    await start(w);
    await w.drain();
    expect((await w.look()).steps).toMatchObject({ held: "done", broke: "done", ship: "unclear" });
    expect(["held", "broke", "ship"].map(seen.count)).toEqual([2, 2, 1]);
    const ends = (await w.executions()).filter(({ key }) => /:(held|broke)$/.test(key));
    expect(ends.map(({ endsBy }) => endsBy)).toEqual(Array(2).fill(w.clock.now() + HOUR));
  } finally {
    await w.close();
  }
}, 60_000);
