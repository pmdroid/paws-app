import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { FakeClock } from "../src/core";
import {
  answerExecutionSteps,
  awayExecutionSteps,
  beginExecutionSteps,
  cancelExecutionSteps,
  cancelTeamExecutionsSteps,
  executionJobKey,
  failExecutionSteps,
  holdExecutionSteps,
  isOpenExecution,
  renewExecutionSteps,
  repairExecutionsSteps,
  retryExecutionSteps,
  saveExecutionSteps,
  settleExecutionSteps,
  startExecutionSteps,
  stopExecutionSteps,
  type Db,
  type Execution,
  type ExecutionClaim,
  type Q,
  type Steps,
} from "../src/db";
import { bench, closeStores, LEASE, open, wanted } from "./execution-bench";
import { dying } from "./stopping-store";

/* Why: Orders of events that nobody thought of. A seed gives one history of an execution: control planes that begin it,
 * die, come back late and take it over, a clock that jumps, doubled and late answers, Stop, Retry and lost jobs. After
 * every event the rules below have to hold. A failure prints the shortest history that still breaks a rule, and the
 * command that runs it again.
 */
const FILE = "test/execution-histories.test.ts";
const server = Boolean(process.env.PAWS_TEST_DATABASE_URL);
const SEED = Number(process.env.HISTORY_SEED ?? 1);
const HISTORIES = Number(process.env.HISTORIES ?? 20);
const EVENTS = 45;
const NOW = Date.UTC(2027, 0, 1);
const KINDS = [
  { kind: "step", changes: false },
  { kind: "step", changes: true },
  { kind: "merge", changes: true },
] as const;
type Kind = (typeof KINDS)[number];

const OUTCOMES = ["result", "later", "error", "refused", "unclear", "nobody"] as const;
const PLACES = ["before", "after"] as const;
const JUMPS = [1, 9_999, 10_000, LEASE - 1, LEASE, 40_000, 60_000, 600_000, -1, -LEASE, -600_000];
type Event =
  | { do: "begin" | "act" | "hold" | "send" | "renew"; by: number }
  | { do: "save"; by: number; came: (typeof OUTCOMES)[number] }
  | { do: "answer"; to: number; failed: boolean }
  | { do: "time"; ms: number }
  | { do: "job"; now: "gone" | "dead" }
  | { do: "wake"; now: "gone" | "dead" }
  | { do: "die"; at: (typeof PLACES)[number]; in: Event }
  | { do: "repair"; dies: number | null }
  | { do: "cancel" | "stop" | "team" | "fail" | "settle" | "start" | "retry" | "other" }
  | { do: "together"; all: Event[] };

/* Why: The same seed gives the same history on every computer. */
function randomOf(seed: number) {
  let state = (seed * 2_654_435_761) >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  const upTo = (n: number) => Math.floor(next() * n);
  return { upTo, pick: <T>(from: readonly T[]): T => from[upTo(from.length)]!, chance: next };
}
type Random = ReturnType<typeof randomOf>;

function eventOf(random: Random, deep = 0): Event {
  const by = random.chance() < 0.75 ? 0 : random.upTo(4);
  const to = random.chance() < 0.75 ? 0 : random.upTo(4);
  const single = ["cancel", "stop", "team", "fail", "settle", "start", "retry", "other"] as const;
  const at = random.upTo(100);
  if (at < 22) return { do: "begin", by };
  if (at < 32) return { do: "act", by };
  if (at < 35) return { do: random.pick(["hold", "renew"] as const), by };
  if (at < 43) return { do: "send", by };
  if (at < 57) return { do: "save", by, came: random.pick(OUTCOMES) };
  if (at < 64) return { do: "answer", to, failed: random.chance() < 0.3 };
  if (at < 78) return { do: "time", ms: random.pick(JUMPS) };
  if (at < 81) return { do: "job", now: random.pick(["gone", "dead"] as const) };
  if (at < 83) return { do: "wake", now: random.pick(["gone", "dead"] as const) };
  if (at < 88) return { do: "repair", dies: random.chance() < 0.5 ? random.upTo(4) : null };
  if (at < 95) return { do: random.pick(single) };
  if (deep) return { do: "begin", by };
  if (at < 98) return { do: "die", at: random.pick(PLACES), in: eventOf(random, 1) };
  /* Why: One control plane does one thing at a time, so each of the three has a claim of its own. */
  const all = Array.from({ length: 3 }, () => eventOf(random, 1));
  return { do: "together", all: all.map((one, n) => ("by" in one ? { ...one, by: n } : one)) };
}

class Died extends Error {}
type Bench = ReturnType<typeof bench>;
type Claim = ExecutionClaim & { acted: boolean };

/* Why: What the history knows of the world outside, which no control plane has to be alive for. */
type World = {
  claims: Claim[];
  commands: { id: string; dispatchId: string }[];
  /* Invariant: How often something outside was changed for one execution, by hand or by a command. */
  acts: Map<string, number>;
  ended: Map<string, Execution>;
  last: Map<string, Execution>;
  names: number;
};

/* Why: The clock of a computer can be set back. The one of the tests can't. */
class JumpingClock implements Pick<FakeClock, "now"> {
  constructor(private at: number) {}
  now = () => this.at;
  advance = (ms: number) => void (this.at += ms);
}

async function play(db: Db, kind: Kind, events: readonly Event[]): Promise<void> {
  const clock = new JumpingClock(NOW);
  const at = bench(db, clock as unknown as FakeClock);
  const key = crypto.randomUUID();
  const ask = wanted(key, { ...kind, team: "t" });
  const world: World = {
    ...{ claims: [], commands: [], names: 0 },
    ...{ acts: new Map(), ended: new Map(), last: new Map() },
  };
  await empty(db);
  await at.start(key, { ...kind, team: "t" });
  for (const event of events) {
    await happen(db, at, world, ask, event);
    await check(db, at, world, ask);
  }
  await finish(db, at, world, ask);
}

/* Why: A history that broke a rule leaves its executions behind, and the next one would work on them. */
const empty = (db: Db) =>
  db.transaction(function* (q) {
    const { execution: e, job: j } = q.t;
    yield* q.exec(q.orm.delete(j));
    yield* q.exec(q.orm.delete(e));
  });

const allOf = (db: Db, key: string) =>
  db.run((q) => {
    const { execution: e } = q.t;
    return q.all(q.orm.select().from(e).where(eq(e.key, key)).orderBy(e.number));
  }) as Promise<Execution[]>;

async function happen(
  db: Db,
  at: Bench,
  world: World,
  ask: ReturnType<typeof wanted>,
  event: Event,
  die?: (typeof PLACES)[number],
): Promise<void> {
  const now = () => at.clock.now();
  /* Why: A control plane dies before its transaction is saved, or before it learns that it was. */
  const saved = async <T>(steps: (q: Q) => Steps<T>): Promise<T> => {
    const came = await db.transaction(function* (q) {
      const value = yield* steps(q);
      if (die === "before") throw new Died();
      return value;
    });
    if (die === "after") throw new Died();
    return came;
  };
  const newest = async () => (await allOf(db, ask.key)).at(-1)!;
  const claim = "by" in event ? world.claims.at(-1 - event.by) : undefined;
  switch (event.do) {
    case "time":
      return at.clock.advance(event.ms);
    case "begin": {
      const job = await at.claim("w");
      if (!job) return;
      const { execution: id } = job.payload as { execution: string };
      const begun = await saved((q) => beginExecutionSteps(q, job, id, now()));
      if (begun) world.claims.push({ job, id, starts: begun.starts, acted: false });
      return;
    }
    case "hold":
      if (claim) await saved((q) => holdExecutionSteps(q, claim, now()));
      return;
    case "renew":
      if (claim && ask.kind === "merge") await saved((q) => renewExecutionSteps(q, claim, now()));
      return;
    case "act": {
      if (!claim || claim.acted) return;
      const may = ask.kind === "merge" ? renewExecutionSteps : holdExecutionSteps;
      if (!(await saved((q) => may(q, claim, now())))) return;
      claim.acted = true;
      world.acts.set(claim.id, (world.acts.get(claim.id) ?? 0) + 1);
      return;
    }
    case "send": {
      if (!claim || claim.acted) return;
      const dispatchId = `command-${world.names++}`;
      const sent = await saved(function* (q) {
        const until = now() + 60_000;
        const went = yield* awayExecutionSteps(q, claim, { dispatchId, until }, now());
        if (went && die !== "before") world.commands.push({ id: claim.id, dispatchId });
        return went;
      });
      if (sent) await at.save(claim, "away");
      return;
    }
    case "save": {
      if (!claim) return;
      /* Why: Only one who knows that nothing happened outside may say so. */
      const acted = claim.acted || world.acts.has(claim.id);
      if (acted && ["later", "refused", "nobody"].includes(event.came)) return;
      const outcome = {
        result: { result: { start: claim.starts } },
        later: { later: now() + 5_000, reason: "Later." },
        error: { failed: "Broke.", again: true },
        refused: { failed: "No.", again: false },
        unclear: { unclear: "Nobody knows." },
        nobody: "away" as const,
      }[event.came];
      await saved((q) => saveExecutionSteps(q, claim, outcome, now()));
      return;
    }
    case "answer": {
      const command = world.commands.at(-1 - event.to);
      if (!command) return;
      const { id, dispatchId } = command;
      const came = event.failed ? { failed: "Broke." } : { result: { dispatchId } };
      await saved((q) => answerExecutionSteps(q, id, dispatchId, came, now()));
      return;
    }
    case "job":
    case "wake": {
      const { id } = await newest();
      const jobKey = event.do === "job" ? executionJobKey(id) : `ended:${id}`;
      await db.run(function* (q) {
        const { job: j } = q.t;
        if (event.now === "gone") yield* q.exec(q.orm.delete(j).where(eq(j.jobKey, jobKey)));
        else yield* q.exec(q.orm.update(j).set({ status: "dead" }).where(eq(j.jobKey, jobKey)));
      });
      return;
    }
    case "repair": {
      const { db: mortal, orStopped } = dying(db, event.dies ?? Infinity);
      await orStopped(mortal.run((q) => repairExecutionsSteps(q, now())));
      return;
    }
    case "die":
      await happen(db, at, world, ask, event.in, event.at).catch((error) => {
        if (!(error instanceof Died)) throw error;
      });
      return;
    case "together":
      await Promise.all(event.all.map((one) => happen(db, at, world, ask, one)));
      return;
    case "team":
      await saved((q) => cancelTeamExecutionsSteps(q, teamOf(ask), "Not any more.", now()));
      return;
    case "start":
      await saved((q) => startExecutionSteps(q, ask, now()));
      return;
    case "other":
      await expect(at.start(ask.key, { ...ask, input: { a: "other" } })).rejects.toThrow("already");
      return;
    default: {
      const { id } = await newest();
      const steps = {
        cancel: (q: Q) => cancelExecutionSteps(q, id, "Stopped.", now()),
        stop: (q: Q) => stopExecutionSteps(q, id, "Stopped.", now()),
        fail: (q: Q) => failExecutionSteps(q, id, "The machine is gone.", now()),
        settle: (q: Q) => settleExecutionSteps(q, id, { settled: true }, now()),
        retry: (q: Q) => retryExecutionSteps(q, id, "u", now()),
      }[event.do];
      await saved(steps as (q: Q) => Steps<unknown>);
    }
  }
}

const teamOf = ({ workspaceId, team, kind }: ReturnType<typeof wanted>) => ({
  ...{ workspaceId, kind },
  team: team!,
});

const valueOf = (row: Execution) =>
  (row.result as { value: Record<string, unknown> } | null)?.value;

/* Invariant: The rules. They look only at what is saved and at what happened outside, never at how Paws came there. */
async function check(db: Db, at: Bench, world: World, ask: ReturnType<typeof wanted>) {
  const rows = await allOf(db, ask.key);
  const jobs = await db.run((q) => q.all(q.orm.select().from(q.t.job)));
  const rule = (name: string, holds: boolean, row?: Execution) => {
    if (!holds) throw new Error(`${name}: ${JSON.stringify(row ?? rows)}`);
  };
  rule(
    "Only the newest number of a key is open",
    rows.every((row, n) => row.number === n + 1 && (n === rows.length - 1 || row.endedAt !== null)),
  );
  for (const row of rows) {
    const before = world.last.get(row.id);
    const over = world.ended.get(row.id);
    const acts = world.acts.get(row.id) ?? 0;
    const commands = world.commands.filter(({ id }) => id === row.id);
    const isOpen = isOpenExecution(row.state);
    const wakes = jobs.filter(({ jobKey }) => jobKey === `ended:${row.id}`);
    rule("It ends once and stays as it ended", !over || Bun.deepEquals(over, row), row);
    rule("It is open or it has an end", isOpen === (row.endedAt === null), row);
    rule("Only the end wakes who asked", wakes.length <= 1 && (!isOpen || !wakes.length), row);
    rule("Starts are counted up", !before || row.starts >= before.starts, row);
    rule(
      "Three errors or five lost starts end it",
      !isOpen || (row.errors < 3 && row.lost < 5),
      row,
    );
    rule(
      "Who takes it over gets no more time",
      ask.kind === "merge" ||
        !(before?.state === "working" && row.state === "working") ||
        before.deadlineAt === row.deadlineAt,
      row,
    );
    rule(
      "Only one that is done has a result",
      (row.state === "done") === (row.result !== null),
      row,
    );
    if (row.state === "done") {
      const { start, dispatchId, settled } = valueOf(row)!;
      rule(
        "The result is the one of its newest start or of the command that it waited for",
        settled === true || (dispatchId ? dispatchId === row.dispatchId : start === row.starts),
        row,
      );
      rule(
        "A result that a control plane saved came in time",
        start === undefined || ask.kind === "merge" || row.endedAt! < row.deadlineAt!,
        row,
      );
    }
    if (ask.changes && ask.kind !== "merge")
      rule("What changes something outside does it once", acts + commands.length <= 1, row);
    if (ask.changes && acts + commands.length > 0)
      rule(
        "What may have changed something never counts as failed or stopped",
        row.state !== "failed" && row.state !== "cancelled",
        row,
      );
    world.last.set(row.id, row);
    if (!isOpen) world.ended.set(row.id, row);
  }
  let may = 0;
  for (const claim of new Set(world.claims.slice(-6)))
    may += Number(await db.transaction((q) => holdExecutionSteps(q, claim, at.clock.now())));
  rule("Only one control plane may act at a time", may <= 1);
}

/* Invariant: Whatever happened, one healthy control plane and the repair bring everything to its end. */
async function finish(db: Db, at: Bench, world: World, ask: ReturnType<typeof wanted>) {
  const left = async () => (await allOf(db, ask.key)).filter(({ endedAt }) => endedAt === null);
  for (let pass = 0; pass < 12 && (await left()).length > 0; pass++) {
    await db.run((q) => repairExecutionsSteps(q, at.clock.now()));
    at.clock.advance(2 * 600_000);
    await at.pass(async () => ({ result: { settled: true } }));
    await check(db, at, world, ask);
  }
  expect(await left()).toEqual([]);
  /* Why: The repair of a wake-up waits until a clock that was set back has caught up. */
  const ends = (await allOf(db, ask.key)).map(({ endedAt }) => endedAt!);
  at.clock.advance(Math.max(0, ...ends.map((end) => end - at.clock.now())));
  await db.run((q) => repairExecutionsSteps(q, at.clock.now()));
  const jobs = await db.run((q) => q.all(q.orm.select().from(q.t.job)));
  const armed = jobs.filter(({ status }) => status === "pending" || status === "running");
  /* Invariant: Nothing is left to do but to wake whoever asked, once for each one that ended. */
  expect(armed.map(({ jobKey }) => jobKey).toSorted()).toEqual(
    (await allOf(db, ask.key)).map(({ id }) => `ended:${id}`).toSorted(),
  );
}

const failure = async (db: Db, kind: Kind, events: readonly Event[]) => {
  try {
    await play(db, kind, events);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
};

/* Why: Leaves out what the failure doesn't need, so a person can read what is left. */
async function shortest(db: Db, kind: Kind, events: readonly Event[]) {
  let kept = [...events];
  for (let size = Math.ceil(kept.length / 2); size >= 1; size = Math.floor(size / 2))
    for (let from = 0; from < kept.length;) {
      const without = kept.toSpliced(from, size);
      if (await failure(db, kind, without)) kept = without;
      else from += size;
    }
  return kept;
}

let db: Db;
beforeAll(async () => {
  db = await open(8);
});
afterAll(closeStores);

test.each(KINDS.map((kind, n) => ({ ...kind, n })))(
  "the rules hold in every history of $kind, changes: $changes",
  async ({ n, ...kind }) => {
    for (let seed = SEED; seed < SEED + HISTORIES; seed++) {
      const random = randomOf(seed * KINDS.length + n);
      const events = Array.from({ length: EVENTS }, () => eventOf(random));
      const message = await failure(db, kind, events);
      if (!message) continue;
      const kept = await shortest(db, kind, events);
      const why = (await failure(db, kind, kept)) ?? message;
      throw new Error(
        [
          `${why}`,
          "The shortest history that breaks it:",
          ...kept.map((event) => `  ${JSON.stringify(event)}`),
          `Run it again: ${server ? "PAWS_TEST_DATABASE_URL=… " : ""}HISTORY_SEED=${seed} HISTORIES=1 bun test ${FILE}`,
        ].join("\n"),
      );
    }
  },
  600_000,
);
