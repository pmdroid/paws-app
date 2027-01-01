import { afterEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  addWorkflowRunSteps,
  endWorkflowRunSteps,
  holdExecutionSteps,
  lockWorkflowRunSteps,
  saveWorkflowRunSteps,
  sayWorkflowStepSteps,
  workflowWordsSteps,
  type Db,
  type ExecutionClaim,
  type Q,
  type WorkflowSaid,
} from "../src/db";
import { createPeople } from "../src/workflows/people";
import { bench, closeStores, LEASE, open } from "./execution-bench";
import { blocked, postgres, settled, stopAfter } from "./postgres-races";
import { ticket, workflowWorld } from "./workflow-files-world";
import { deploysPlugin, type Watching } from "./workflow-plugins";

const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  await closeStores();
});

const FILE = `title: Ship and watch
trigger:
  - use: pylon/ticket
    with: { route: storefront }
steps:
  watch:
    use: deploys/watch
    title: Roll out to the shop
    takes: { report: trigger }
    says:
      rolling: "{ready} of {all} shop servers are updated"
  look:
    use: paws/decision
    takes: { show: watch }
    with:
      choices: { good: Looks good, bad: Something is wrong }
    says:
      asking: Somebody has to look at the shop
`;
const gives = { text: "All good", things: [] };

async function watching(run: (paws: Watching) => Promise<typeof gives>) {
  const world = await workflowWorld({});
  closers.push(world.close);
  const { plugins, first, db } = world;
  const extension = deploysPlugin(run) as never;
  plugins.push({ package: "@acme/deploys", label: "deploys", build: "one", extension });
  world.repository.files = { "support/watch": FILE };
  world.repository.commit = "c2";
  await first.service.read();
  await world.start("pylon", "ticket", ticket());
  const { id } = await world.run();
  const people = createPeople({ store: db, own: first.own, contextOf: first.service.contextOf });
  return {
    ...{ world, id },
    rows: () => db.run((q) => q.all(q.orm.select().from(q.t.workflowStepSaid))),
    words: async (step: string) =>
      (await db.run((q) => workflowWordsSteps(q, [id]))).get(id)!.get(step)!,
    page: async (step: string) =>
      (await people.read({ workspaceId: "w", userId: "member", keys: [] }, id))!.steps.find(
        ({ name }) => name === step,
      )!,
  };
}

test("a step says where it is, and the revision of the run stays", async () => {
  const said = Promise.withResolvers<void>();
  const goes = Promise.withResolvers<void>();
  const w = await watching(async (paws) => {
    await paws.say("rolling", { ready: 2, all: 5, host: "shop-1" }, { until: 99 });
    said.resolve();
    await goes.promise;
    await paws.say("live", { all: 5 });
    return gives;
  });
  const { revision } = await w.world.run();
  const drained = w.world.drain();
  await said.promise;
  expect(await w.words("watch")).toMatchObject({
    title: "Watch the deploy",
    says: {
      ...{ state: "rolling", means: "working", line: "2 of 5 shop servers are updated" },
      ...{ outside: "2 of 5 servers are updated", outsideFile: "2 of 5 shop servers are updated" },
      ...{ facts: { ready: 2, all: 5, host: "shop-1" }, until: 99 },
    },
  });
  expect((await w.world.run()).revision).toBe(revision);
  expect(await w.page("watch")).toMatchObject({
    ...{ title: "Roll out to the shop", state: "running" },
    says: { line: "2 of 5 shop servers are updated", detail: null },
  });
  goes.resolve();
  expect(await drained).toMatchObject({ steps: { watch: "done", look: "asking" } });
  expect(await w.page("watch")).toMatchObject({ says: { line: "All 5 servers are updated" } });
  expect(await w.page("look")).toMatchObject({
    ...{ title: "Ask a person", says: { line: "Somebody has to look at the shop" } },
  });
  expect((await w.words("look")).says).toMatchObject({
    ...{ means: "person", who: "team", act: "open-run", outside: "Somebody has to decide" },
  });
  await w.world.decide("look", "good", gives);
  expect((await w.words("look")).says).toBeNull();
});

test("a result that is followed by an error never shows, and the next try begins without words", async () => {
  const second = Promise.withResolvers<void>();
  const goes = Promise.withResolvers<void>();
  let tries = 0;
  const w = await watching(async (paws) => {
    if (++tries === 2) {
      second.resolve();
      await goes.promise;
    }
    await paws.say("rolling", { ready: tries, all: 5, host: "a" });
    await paws.say("live", { all: 5 });
    throw new Error("The connection broke");
  });
  await w.world.drain();
  const { execution } = (await w.world.run()).steps.watch!;
  expect([tries, await w.rows()]).toEqual([1, []]);
  expect((await w.words("watch")).says).toBeNull();

  w.world.clock.advance(60_000);
  const drained = w.world.drain();
  await second.promise;
  expect((await w.world.run()).steps.watch!.execution).toBe(execution);
  expect(await w.page("watch")).toMatchObject({ state: "running", says: null });
  goes.resolve();
  await drained;
  await w.world.drainTries();
  expect(tries).toBe(3);
  expect(await w.page("watch")).toMatchObject({
    ...{ state: "failed", says: null, reason: "The connection broke" },
  });
  expect((await w.rows()).filter(({ means }) => means === "result")).toEqual([]);
});

test("what a step may not say changes nothing, and the step goes on", async () => {
  const w = await watching(async (paws) => {
    const say = paws.say as (state: string, facts: unknown) => Promise<void>;
    await say("gone", {});
    await say("rolling", { ready: 1, all: 5, host: "a", link: "x" });
    await say("rolling", { ready: "1", all: 5, host: "a" });
    await say("refused", {});
    return gives;
  });
  expect(await w.world.drain()).toMatchObject({ steps: { watch: "done" } });
  expect(await w.rows()).toEqual([]);
  const journal = w.world.journal.join("\n");
  for (const reason of ["no state", "no fact", "isn't a", "can't use it here"])
    expect(journal).toContain(reason);
});

test("a thrown problem ends the try with its words", async () => {
  const w = await watching(async (paws) => {
    throw paws.problem("refused", {});
  });
  await w.world.drainTries();
  expect(await w.page("watch")).toMatchObject({
    ...{ state: "failed", reason: "The deploy server refused the key" },
  });
});

test("the title and the words outlive the plugin, and words after the end don't count", async () => {
  let paws: Watching | undefined;
  const w = await watching(async (given) => {
    paws = given;
    await given.say("rolling", { ready: 2, all: 5, host: "a" });
    await given.say("live", { all: 5 });
    return gives;
  });
  await w.world.drain();
  const before = await w.rows();
  await paws!.say("rolling", { ready: 3, all: 5, host: "a" });
  expect(await w.rows()).toEqual(before);

  w.world.plugins.pop();
  expect((await w.world.first.service.contextOf("w")).kit.steps.has("deploys/watch")).toBe(false);
  expect(await w.words("watch")).toMatchObject({
    ...{ title: "Watch the deploy", says: { line: "All 5 servers are updated" } },
  });
  expect(await w.page("watch")).toMatchObject({
    ...{ title: "Roll out to the shop", says: { line: "All 5 servers are updated" } },
  });
  /* Why: A file without a title shows the one that the plugin had when the run began. */
  const { definition } = await w.world.run();
  const { title: _, ...watch } = definition.steps.watch!;
  await w.world.db.run((q) =>
    q.exec(
      q.orm
        .update(q.t.workflowRun)
        .set({ definition: { ...definition, steps: { ...definition.steps, watch } } })
        .where(eq(q.t.workflowRun.id, w.id)),
    ),
  );
  expect((await w.page("watch")).title).toBe("Watch the deploy");
});

test("a control plane that lost the step can't say anything for the one that has it now", async () => {
  const said = Promise.withResolvers<void>();
  const goes = Promise.withResolvers<void>();
  const again = Promise.withResolvers<void>();
  const ends = Promise.withResolvers<void>();
  let tries = 0;
  const w = await watching(async (paws) => {
    const mine = ++tries;
    if (mine === 1) {
      await paws.say("rolling", { ready: 1, all: 5, host: "a" });
      said.resolve();
      await goes.promise;
      await paws.say("queued", {});
      return gives;
    }
    again.resolve();
    await ends.promise;
    return gives;
  });
  const late = (await w.world.plane("slow")).drain();
  await said.promise;
  w.world.clock.advance(60_000);
  const drained = w.world.drain();
  await again.promise;
  expect(await w.rows()).toEqual([]);
  goes.resolve();
  await late;
  expect(await w.rows()).toEqual([]);
  ends.resolve();
  expect(await drained).toMatchObject({ steps: { watch: "done" } });
});

describe("who may still say something", () => {
  const words = (state: string): WorkflowSaid => ({
    ...{ state, means: "working", line: state, detail: null, outside: state, outsideFile: null },
    ...{ who: null, act: null, facts: {}, until: null },
  });
  async function held(connections?: number) {
    const db = await open(connections);
    const b = bench(db);
    const execution = await b.start("watch");
    const run = (await db.transaction(function* (q) {
      const of = { workspaceId: "w", workflow: "x", team: null, subject: "s", version: 1 };
      const made = yield* addWorkflowRunSteps(
        q,
        {
          ...{ ...of, trigger: "a/b", definition: { steps: {} }, commit: null, input: {} },
          ...{ content: "c", itemId: null, why: null },
        },
        { watch: { state: "open" } },
        1,
      );
      const watch = { state: "running" as const, execution };
      yield* saveWorkflowRunSteps(q, made!, { ...made!, steps: { watch } }, 1);
      return made;
    }))!.id;
    const say = (claim: ExecutionClaim, state: string) =>
      db.transaction(function* (q) {
        if (!(yield* holdExecutionSteps(q, claim, b.clock.now()))) return false;
        const at = { run, step: "watch", execution: claim.id };
        return yield* sayWorkflowStepSteps(q, at, words(state), b.clock.now());
      });
    const now = async () =>
      (await db.run((q) => workflowWordsSteps(q, [run]))).get(run)!.get("watch")!.says;
    return { ...b, ...{ execution, run, say, now } };
  }

  test("only the newest start, while it has its lease", async () => {
    const b = await held();
    const first = await b.begin(b.execution);
    expect(await b.say(first, "one")).toBe(true);
    b.clock.advance(1_000);
    expect(await b.say(first, "one")).toBe(true);
    const since = b.clock.now() - 1_000;
    expect(await b.now()).toMatchObject({ state: "one", since, saidAt: since + 1_000 });
    expect(await b.say(first, "two")).toBe(true);
    expect(await b.now()).toMatchObject({ state: "two", since: since + 1_000 });

    b.clock.advance(LEASE + 1);
    expect(await b.say(first, "late")).toBe(false);
    expect(await b.now()).toMatchObject({ state: "two" });

    const second = await b.begin(b.execution, "other");
    expect(await b.now()).toBeNull();
    expect(await b.say(first, "late")).toBe(false);
    expect(await b.say(second, "three")).toBe(true);
    expect(await b.now()).toMatchObject({ state: "three" });
  });

  test("an error clears the words and keeps the execution", async () => {
    const b = await held();
    const first = await b.begin(b.execution);
    await b.say(first, "one");
    await b.save(first, { failed: "No", again: true });
    expect(await b.now()).toBeNull();
    expect(await b.say(first, "late")).toBe(false);
    b.clock.advance(60_000);
    const second = await b.begin(b.execution);
    expect([second.id, second.starts]).toEqual([first.id, first.starts + 1]);
    expect(await b.say(first, "late")).toBe(false);
    expect(await b.say(second, "two")).toBe(true);
  });

  test("a wait keeps the words", async () => {
    const b = await held();
    const first = await b.begin(b.execution);
    await b.say(first, "one");
    await b.save(first, { later: b.clock.now() + 1, reason: "Not yet" });
    expect(await b.now()).toMatchObject({ state: "one" });
  });

  test("nobody after the end, and nobody for a step that went on without it", async () => {
    const b = await held();
    const first = await b.begin(b.execution);
    await b.db.run((q) => q.exec(q.orm.update(q.t.workflowStep).set({ executionId: null })));
    expect(await b.say(first, "one")).toBe(false);
    await b.db.run((q) => q.exec(q.orm.update(q.t.workflowStep).set({ executionId: b.execution })));
    await b.say(first, "two");
    await b.save(first, { result: { gives: {} } });
    expect(await b.say(first, "late")).toBe(false);
    /* Invariant: What it said while it worked is no result, also when the run took the end in. */
    await b.db.run((q) => q.exec(q.orm.update(q.t.workflowStep).set({ state: "done" })));
    expect(await b.now()).toBeNull();
  });

  const ending = (b: Awaited<ReturnType<typeof held>>) => ({
    result: { gives: {} },
    *also(q: Q, now: number) {
      const at = { run: b.run, step: "watch", execution: b.execution };
      yield* sayWorkflowStepSteps(q, at, { ...words("live"), means: "result" }, now);
    },
  });

  test("a result that came too late says nothing", async () => {
    const b = await held();
    const claim = await b.begin(b.execution);
    b.clock.advance(60_000);
    await b.save(claim, ending(b));
    expect(await b.read(b.execution)).toMatchObject({ state: "failed" });
    expect(await b.db.run((q) => q.all(q.orm.select().from(q.t.workflowStepSaid)))).toEqual([]);
  });

  test("the words of a result show once the step is saved as done", async () => {
    const b = await held();
    await b.save(await b.begin(b.execution), ending(b));
    expect(await b.now()).toBeNull();
    await b.db.run((q) => q.exec(q.orm.update(q.t.workflowStep).set({ state: "done" })));
    expect(await b.now()).toMatchObject({ state: "live", means: "result" });
  });

  test.skipIf(!postgres)("saving words and moving the run never wait for each other", async () => {
    const b = await held(4);
    const claim = await b.begin(b.execution);
    const isSaid = (text: string) => text.startsWith('insert into "workflow_step_said"');
    const isMoved = (text: string) => text.startsWith('update "workflow_step"');
    const sayIn = (db: Db, state: string) =>
      db.transaction(function* (q) {
        if (!(yield* holdExecutionSteps(q, claim, b.clock.now()))) return false;
        const at = { run: b.run, step: "watch", execution: claim.id };
        return yield* sayWorkflowStepSteps(q, at, words(state), b.clock.now());
      });
    const move = (db: Db, closed: "stopped" | null) =>
      db.transaction(function* (q) {
        const run = (yield* lockWorkflowRunSteps(q, b.run))!;
        const watch = { ...run.steps.watch!, hint: "Look again" };
        yield* saveWorkflowRunSteps(q, run, { ...run, steps: { watch } }, 2);
        if (closed) yield* endWorkflowRunSteps(q, run, closed, "Stopped.", 2);
      });

    const moving = stopAfter(b.db, isMoved);
    const moved = settled(move(moving.db, null));
    await moving.seen;
    expect(await sayIn(b.db, "one")).toBe(true);
    moving.go();
    expect(await moved).toEqual({ value: undefined });

    const saying = stopAfter(b.db, isSaid);
    const said = settled(sayIn(saying.db, "two"));
    await saying.seen;
    const stopped = settled(move(b.db, "stopped"));
    expect(await blocked(b.db, stopped)).toBe(true);
    saying.go();
    expect([await said, await stopped]).toEqual([{ value: true }, { value: undefined }]);
    expect(await sayIn(b.db, "late")).toBe(false);
    expect(await b.read(b.execution)).toMatchObject({ state: "cancelled" });
  });
});
