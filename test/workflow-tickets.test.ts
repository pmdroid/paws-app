import { afterEach, describe, expect, test } from "bun:test";
import { workKeyOf } from "../src/workflows/work";
import { startWorkSteps } from "../src/work-start";
import { example, plan, ticket, workflowWorld, type WorldOptions } from "./workflow-files-world";
import { waitFor } from "./wait-for";

const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const shut of closers.splice(0).reverse()) await shut();
});
async function world(files: Record<string, string>, options?: WorldOptions) {
  const made = await workflowWorld(files, options);
  closers.push(made.close);
  return made;
}
type World = Awaited<ReturnType<typeof world>>;
const triage = { "support/storefront": example("support/storefront") };
const twice = { ...triage, "support/again": example("support/storefront") };
const changed = ticket("storefront", { text: "It shows nothing since version 4" });

async function waiting(files = triage, options?: WorldOptions) {
  const w = await world(files, options);
  await w.start("pylon", "ticket", ticket());
  await w.drain();
  return w;
}

/* Invariant: The runs of the ticket and, apart from them, those of the work that one of them started. */
async function splitRuns(w: World) {
  const all = await w.runs();
  return { ticket: all.filter((run) => !run.itemId), work: all.filter((run) => run.itemId) };
}

test("the same ticket again changes nothing, and a changed one replaces the run that waits", async () => {
  const w = await waiting();
  const [first] = await w.start("pylon", "ticket", ticket());
  expect((await w.runs()).map(({ id }) => id)).toEqual([first!]);
  expect((await w.look()).state).toBe("waiting");

  const [second] = await w.start("pylon", "ticket", changed);
  expect((await w.look(first)).state).toBe("replaced");
  expect(await w.decide("decide", "go", plan, { id: first! })).toBe("This run is closed.");
  expect(await w.run(second)).toMatchObject({ version: 2, input: changed.gives });
  expect((await w.drain(second)).state).toBe("waiting");
  await w.decide("decide", "go", plan, { id: second! });
  await w.drain();
  expect(await w.work()).toHaveLength(1);

  /* Why: The agent works from here on, so another change starts nothing. */
  expect(await w.start("pylon", "ticket", ticket("storefront", { text: "Third" }))).toEqual([
    second!,
  ]);
  const runs = await splitRuns(w);
  expect([runs.ticket.length, runs.work.length, (await w.work()).length]).toEqual([2, 1, 1]);
});

test("the old text again after a change starts a third version", async () => {
  const w = await waiting();
  await w.start("pylon", "ticket", changed);
  await w.start("pylon", "ticket", ticket());
  expect((await w.runs()).map(({ version, state }) => [version, state])).toEqual([
    [1, "replaced"],
    [2, "replaced"],
    [3, "running"],
  ]);
});

test("a ticket that changes while the plan is being written drops the late plan", async () => {
  const late = Promise.withResolvers<object>();
  let first = true;
  const answer = () => {
    if (!first) return { ...plan, title: "New" };
    first = false;
    return late.promise;
  };
  const w = await world(triage, { helper: { plan: answer } });
  const [old] = await w.start("pylon", "ticket", ticket());
  const working = w.drain();
  await waitFor(() => w.asked.some(({ is }) => is === "plan"));
  const [fresh] = await w.start("pylon", "ticket", changed);
  late.resolve({ ...plan, title: "Old" });
  await working;
  await w.drain();
  expect(await w.look(old)).toMatchObject({ state: "replaced", steps: { decide: "open" } });
  expect((await w.run(old)).steps.plan!.gives).toBeUndefined();
  expect((await w.executions("ask")).find(({ reason }) => reason)).toMatchObject({
    ...{ state: "cancelled", reason: "A newer version came.", result: null },
  });
  expect(await w.look(fresh)).toMatchObject({ rows: { plan: { gives: { title: "New" } } } });
});

test("a press and a changed ticket at the same moment: only one of them counts", async () => {
  for (const first of ["press", "ticket"]) {
    const w = await waiting(triage, { connections: 4 });
    const { id } = await w.run();
    const go = () => w.decide("decide", "go", plan, { id });
    const change = () => w.start("pylon", "ticket", changed);
    await Promise.all(first === "press" ? [go(), change()] : [change(), go()]);
    await w.drain();
    const runs = await splitRuns(w);
    if ((await w.look(id)).state === "replaced") {
      expect([runs.ticket.length, runs.work.length]).toEqual([2, 0]);
      expect(await w.work()).toEqual([]);
    } else {
      expect([runs.ticket.length, runs.work.length]).toEqual([1, 1]);
      expect((await w.look(id)).state).toBe("done");
      expect(await w.work()).toHaveLength(1);
    }
  }
});

test("ten deliveries of one ticket at once on two control planes give one run", async () => {
  const w = await world(triage, { connections: 4 });
  const second = await w.plane("two");
  const ids = await Promise.all(
    Array.from({ length: 10 }, (_, at) =>
      w.start("pylon", "ticket", ticket(), at % 2 ? second : w.first),
    ),
  );
  expect(new Set(ids.flat()).size).toBe(1);
  expect(await w.runs()).toHaveLength(1);
  expect(await w.executions()).toHaveLength(2);
});

test("two workflows on one ticket give one piece of work and one agent", async () => {
  const w = await waiting(twice);
  const [a, b] = await w.runs();
  for (const { id } of [a!, b!]) {
    expect(await w.decide("decide", "go", plan, { id })).toBe("saved");
    expect((await w.drain(id)).state).toBe("done");
  }
  const [work, ...more] = await w.work();
  expect(more).toEqual([]);
  for (const { id } of [a!, b!])
    expect((await w.run(id)).steps.start!.gives).toEqual({ work: work!.id });
});

test("two workflows on one ticket, pressed at once on two control planes", async () => {
  const w = await waiting(twice, { connections: 4 });
  const second = await w.plane("two");
  for (const { id } of await w.runs()) await w.decide("decide", "go", plan, { id });
  await Promise.all([w.first.drain(), second.drain()]);
  await w.drainTries();
  const runs = await splitRuns(w);
  expect(runs.ticket.map(({ state }) => state)).toEqual(["done", "done"]);
  expect(runs.work).toHaveLength(1);
  expect(await w.work()).toHaveLength(1);
});

describe("one ticket is one piece of work", () => {
  const saved = async (w: World, id: string, title: string, choice = "save") => {
    await w.decide("decide", choice, { ...plan, title }, { id });
    await w.drain(id);
  };

  test("Save, then another text and Start work: the same work with the new text", async () => {
    const w = await waiting(twice);
    const [a, b] = await w.runs();
    await saved(w, a!.id, "First");
    const [kept] = await w.work();
    expect(kept).toMatchObject({ title: "First", state: "proposed" });
    await saved(w, b!.id, "Second", "go");
    expect(await w.work()).toMatchObject([
      { id: kept!.id, title: "Second", startedAt: w.clock.now(), startedBy: "member" },
    ]);
  });

  test("Start work, then Save with another text: the agent's text stays", async () => {
    const w = await waiting(twice);
    const [a, b] = await w.runs();
    await saved(w, a!.id, "First", "go");
    await saved(w, b!.id, "Second");
    expect((await w.look(b!.id)).state).toBe("done");
    expect(await w.work()).toMatchObject([{ title: "First" }]);
  });

  test("work that somebody already started from the work list is linked and not started again", async () => {
    const w = await waiting(twice);
    const [a, b] = await w.runs();
    await saved(w, a!.id, "First");
    const [kept] = await w.work();
    const by = { workspaceId: "w", userId: "admin" };
    const started = await w.db.transaction((q) =>
      startWorkSteps(q, {
        actor: by,
        itemId: kept!.id,
        expectedVersion: kept!.version,
        now: w.clock.now(),
      }),
    );
    expect(started.ok).toBe(true);
    await saved(w, b!.id, "Second", "go");
    expect(await w.look(b!.id)).toMatchObject({
      ...{ state: "done", rows: { start: { gives: { work: kept!.id } } } },
    });
    expect(await w.work()).toMatchObject([{ title: "First", startedBy: "admin" }]);
  });

  test("a ticket id of 200 characters, and the same id in two workspaces", async () => {
    const key = "t".repeat(200);
    const w = await world(triage);
    await w.other();
    await w.start("pylon", "ticket", ticket("storefront", {}, key));
    await w.start("pylon", "ticket", ticket("storefront", {}, key), w.first, "other");
    await w.drain();
    for (const workspaceId of ["w", "other"]) {
      const [run] = await w.runs(workspaceId);
      if (workspaceId === "other") await w.write("plan", plan, { id: run!.id });
      expect(await w.decide("decide", "go", plan, { id: run!.id })).toBe("saved");
      expect((await w.drain(run!.id)).state).toBe("done");
    }
    const work = await w.work();
    expect(work.map((one) => one.workspaceId).toSorted()).toEqual(["other", "w"]);
    expect(work.map((one) => one.key)).toEqual(Array(2).fill(workKeyOf(`pylon:${key}`)));
  });
});
