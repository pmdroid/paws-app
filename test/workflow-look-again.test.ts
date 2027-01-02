import { afterEach, describe, expect, test } from "bun:test";
import { workflowWordsSteps } from "../src/db";
import { dying } from "./stopping-store";
import { waitFor } from "./wait-for";
import { ticket, type WorkflowWorld } from "./workflow-files-world";
import { HOUR, live, look, lookWorld, MINUTE, shipsAs, type Say } from "./workflow-look-world";
import { allowWrites, failWrites } from "./workflow-world";

const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const shut of closers.splice(0).reverse()) await shut();
});
async function open(...given: Parameters<typeof lookWorld>) {
  const world = await lookWorld(...given);
  closers.push(world.w.close);
  return world;
}
const KNOWN = "known: { use: workflows/find-work, takes: { report: trigger } }";
const held = () => Promise.withResolvers<typeof live>();
const reasonOf = async (w: WorkflowWorld, id = "watch") => (await w.look()).rows[id]!.reason;

describe("a step that looks again", () => {
  test("a wait of 15 seconds wakes once", async () => {
    const { w, count, pass, execution } = await open({
      calls: { watch: [() => look(15_000), () => live] },
    });
    expect((await w.drain()).steps.watch).toBe("running");
    await pass(14_999);
    expect(count("watch")).toBe(1);
    expect((await pass(1)).steps.watch).toBe("done");
    expect(count("watch")).toBe(2);
    expect(await execution("watch")).toMatchObject({ number: 1, starts: 2, errors: 0 });
  });

  test("a wait is at least 5 seconds and at most an hour", async () => {
    const { w, count, pass } = await open({
      ...{ minutes: 1440, calls: { watch: [() => look(1), () => look(10 * HOUR), () => live] } },
    });
    await w.drain();
    await pass(4_999);
    expect(count("watch")).toBe(1);
    await pass(1);
    expect(count("watch")).toBe(2);
    await pass(HOUR - 1);
    expect(count("watch")).toBe(2);
    await pass(1);
    expect(count("watch")).toBe(3);
  });

  test("a wait of an hour with ten seconds left ends at the end, without a call", async () => {
    const { w, count, pass } = await open({
      ...{ minutes: 5, calls: { watch: [() => look(290_000), () => look(HOUR)] } },
    });
    await w.drain();
    await pass(290_000);
    expect(count("watch")).toBe(2);
    expect((await pass(9_999)).steps.watch).toBe("running");
    expect((await pass(1)).steps.watch).toBe("failed");
    expect([count("watch"), await reasonOf(w)]).toEqual([2, "It took too long."]);
  });

  test("without `minutes` a step has an hour", async () => {
    const { w, execution } = await open({ calls: { watch: [() => look(HOUR)] } });
    await w.drain();
    expect((await execution("watch"))!.endsBy).toBe(w.clock.now() + HOUR);
  });

  test("its words stay while it waits, and an error takes them away", async () => {
    const { w, pass } = await open({
      calls: {
        watch: [
          async (paws) => {
            await paws.say("rolling", { ready: 1, all: 5, host: "a" });
            await paws.say("live", { all: 5 });
            return look(MINUTE);
          },
          () => look(MINUTE),
          () => {
            throw new Error("The connection broke");
          },
        ],
      },
    });
    const { id } = await w.run();
    const line = async () =>
      (await w.db.run((q) => workflowWordsSteps(q, [id]))).get(id)!.get("watch")!.says?.line;
    await w.drain();
    /* Invariant: Words of a result show only once the step is done, and the newest words count. */
    expect(await line()).toBe("1 of 5 servers are updated on a");
    await pass(MINUTE);
    expect(await line()).toBe("1 of 5 servers are updated on a");
    await pass(MINUTE);
    expect((await w.look()).steps.watch).toBe("running");
    expect(await line()).toBeUndefined();
  });

  test("errors between two looks are tried again and count from zero after a good one", async () => {
    const broken = () => {
      throw new Error("The connection broke");
    };
    const { w, pass, count, execution } = await open({
      calls: { watch: [broken, broken, () => look(MINUTE), broken, broken, () => live] },
    });
    const { endsBy } = (await w.drain(), await execution("watch"))!;
    for (const ms of [10_000, 40_000, MINUTE, 10_000, 40_000]) await pass(ms);
    expect([count("watch"), (await w.look()).steps.watch]).toEqual([6, "done"]);
    expect((await execution("watch"))!.endsBy).toBe(endsBy);
  });

  test("an error right before the end isn't tried again after it", async () => {
    const { w, pass, count } = await open({
      minutes: 1,
      calls: {
        watch: [
          () => look(55_000),
          () => {
            throw new Error("The connection broke");
          },
        ],
      },
    });
    await w.drain();
    expect((await pass(55_000)).steps.watch).toBe("failed");
    expect([count("watch"), await reasonOf(w)]).toEqual([2, "The connection broke"]);
  });

  test("restarts never move the end, and a result after the end is refused", async () => {
    const last = held();
    const calls = { watch: [() => look(MINUTE), () => look(MINUTE), () => last.promise] };
    const { w, called, execution } = await open({ minutes: 4, calls });
    await w.drain();
    const end = w.clock.now() + 4 * MINUTE;
    expect((await execution("watch"))!.endsBy).toBe(end);
    for (let start = 2; start <= 3; start++) {
      const plane = await w.plane(`plane-${start}`);
      w.clock.advance(MINUTE);
      void plane.drain();
      await called("watch", start);
      expect((await execution("watch"))!.endsBy).toBe(end);
    }
    /* Invariant: Two minutes are left, so this call has less than its five. */
    expect((await execution("watch"))!.deadlineAt).toBe(end);
    w.clock.advance(2 * MINUTE);
    last.resolve(live);
    await w.drain();
    expect(await w.look()).toMatchObject({ state: "stopped", steps: { watch: "failed" } });
    expect(await reasonOf(w)).toBe("It took too long.");
    expect((await execution("watch"))!.result).toBeNull();
  });

  test("Retry by a person gives a new end", async () => {
    const { w, pass, execution } = await open({
      ...{ minutes: 1, calls: { watch: [() => look(HOUR), () => live] } },
    });
    await w.drain();
    expect((await pass(MINUTE)).steps.watch).toBe("failed");
    expect(await w.retry("watch")).toBe("saved");
    expect((await execution("watch"))!.endsBy).toBeNull();
    expect((await w.drain()).steps.watch).toBe("done");
    expect(await execution("watch")).toMatchObject({ number: 2, endsBy: w.clock.now() + MINUTE });
  });
});

describe("four places for work", () => {
  const names = (count: number) => Array.from({ length: count }, (_, at) => `watch${at}`);

  test("four looks that wait let a fifth step start", async () => {
    const steps = names(5);
    const calls = Object.fromEntries(steps.map((id) => [id, [() => look(MINUTE), () => live]]));
    const { w, keys, pass } = await open({ steps, calls });
    await w.drain();
    expect(keys.map((key) => key.split(":")[1]).toSorted()).toEqual(steps);
    expect((await pass(MINUTE)).state).toBe("done");
  });

  test("looks that wake together wait for a place, and never more than four work", async () => {
    const steps = names(6);
    const goes = held();
    const calls = Object.fromEntries(
      steps.map((id) => [id, [() => look(MINUTE), () => goes.promise]]),
    );
    const { w, pass, keys, most, working, planes } = await open({
      ...{ steps, calls, connections: 8 },
    });
    await w.drain();
    w.clock.advance(MINUTE);
    const drained = planes(steps);
    const parked = async () =>
      (await w.executions()).filter(({ state, looksAt }) => state === "waiting" && looksAt);
    await waitFor(async () => working() === 4 && (await parked()).length === 2);
    expect(keys).toHaveLength(10);
    /* Invariant: They are due since a minute, and come back ten seconds later. */
    expect((await parked()).map(({ looksAt }) => looksAt)).toEqual([w.clock.now(), w.clock.now()]);
    goes.resolve(live);
    await drained;
    expect((await pass(9_999)).state).toBe("running");
    expect((await pass(1)).state).toBe("done");
    expect([keys.length, most()]).toEqual([12, 4]);
  });

  test("a look that is due goes before a step that hasn't started", async () => {
    const [first, ...rest] = names(6);
    const goes = Object.fromEntries(rest.map((id) => [id, held()]));
    const { w, pass, count, working } = await open({
      steps: [first!, ...rest],
      calls: {
        [first!]: [() => look(5_000), () => live],
        ...Object.fromEntries(rest.map((id) => [id, [() => goes[id]!.promise]])),
      },
    });
    const planes = await Promise.all(rest.map((id) => w.plane(id)));
    const drained = planes.map((plane) => plane.drain());
    await waitFor(() => working() === 4 && count(first!) === 1);
    await waitFor(async () => (await w.look()).steps.watch5 === "ready");
    /* Why: The look is due, and the other four still work. */
    await pass(5_000);
    expect(count(first!)).toBe(1);
    goes.watch1!.resolve(live);
    await waitFor(async () => (await w.look()).steps.watch1 === "done");
    await w.drain();
    expect((await w.look()).steps.watch5).toBe("ready");
    goes.watch5!.resolve(live);
    expect((await pass(10_000)).steps).toMatchObject({ [first!]: "done", watch5: "done" });
    for (const { resolve } of Object.values(goes)) resolve(live);
    await Promise.all(drained);
    expect((await w.look()).state).toBe("done");
  });

  test("the end of a step comes also while four others work", async () => {
    const [first, ...rest] = names(5);
    const goes = held();
    const { w, pass, count, working } = await open({
      ...{ minutes: 1, steps: [first!, ...rest] },
      calls: {
        [first!]: [() => look(50_000), () => live],
        ...Object.fromEntries(rest.map((id) => [id, [() => look(5_000), () => goes.promise]])),
      },
    });
    await w.drain();
    w.clock.advance(49_000);
    const planes = await Promise.all(rest.map((id) => w.plane(id)));
    const drained = planes.map((plane) => plane.drain());
    await waitFor(() => working() === 4);
    await pass(1_000);
    expect((await w.look()).steps[first!]).toBe("running");
    await pass(10_000);
    expect(await reasonOf(w, first!)).toBe("It took too long.");
    expect(count(first!)).toBe(1);
    goes.resolve(live);
    await Promise.all(drained);
  });
});

describe("a plugin that isn't set up", () => {
  test("its step waits without an execution, and the steps beside it go on", async () => {
    const { w, configure, setUp, count } = await open({ unset: true, lines: [KNOWN] });
    const { steps, rows } = await w.drain();
    expect(steps).toEqual({ watch: "ready", known: "done" });
    expect(rows.watch).toMatchObject({ setupSince: w.clock.now() });
    expect(rows.watch!.reason).toContain("An admin has to set up the plugin");
    expect(rows.watch!.execution).toBeUndefined();
    /* Invariant: Nobody's press gets refused, because waiting is no change. */
    const { revision } = await w.run();
    for (let minute = 0; minute < 3; minute++) {
      w.clock.advance(MINUTE);
      await w.first.service.repair();
      await setUp();
    }
    expect((await w.run()).revision).toBe(revision);

    await configure();
    await setUp();
    const after = await w.drain();
    expect([after.state, count("watch")]).toEqual(["done", 1]);
    expect(after.rows.watch!.setupSince).toBeUndefined();
  });

  test("a notice that got lost is made up for within a minute", async () => {
    const calls = { watch: [() => look(MINUTE), () => live] };
    const { w, remove, install, pass, count, configure } = await open({ calls, unset: true });
    await w.drain();
    await configure();
    await w.first.service.repair();
    await w.drain();
    expect(count("watch")).toBe(1);

    remove();
    await pass(MINUTE);
    expect([(await w.look()).steps.watch, count("watch")]).toEqual(["running", 1]);
    install();
    expect((await pass(MINUTE)).steps.watch).toBe("done");
  });

  test("a plugin that goes away between two looks moves the end by that time, once", async () => {
    const calls = { watch: [() => look(MINUTE), () => look(MINUTE)] };
    const { w, remove, install, pass, execution, count, setUp } = await open({ calls, minutes: 3 });
    await w.drain();
    const end = w.clock.now() + 3 * MINUTE;
    remove();
    await pass(MINUTE);
    expect(await execution("watch")).toMatchObject({
      ...{ state: "waiting", endsBy: end, setupSince: w.clock.now(), looksAt: null, errors: 0 },
    });
    /* Why: Longer than the step has, over several checks and a restart. */
    for (let minute = 0; minute < 3; minute++) await pass(MINUTE);
    await (await w.plane("two")).drain();
    expect(await execution("watch")).toMatchObject({ state: "waiting", endsBy: end });
    install();
    w.clock.advance(30_000);
    await setUp();
    await w.drain();
    const moved = { endsBy: end + 3.5 * MINUTE, setupSince: null };
    expect([count("watch"), await execution("watch")]).toMatchObject([2, moved]);
    await pass(MINUTE);
    expect([count("watch"), await execution("watch")]).toMatchObject([3, moved]);
    await pass(MINUTE);
    expect((await w.look()).steps.watch).toBe("failed");
    expect(await reasonOf(w)).toBe("It took too long.");
  });

  test("after the setup, a step that had to wait for a place has its full time", async () => {
    const steps = Array.from({ length: 5 }, (_, at) => `watch${at}`);
    const goes = held();
    const all = (calls: () => unknown) => Object.fromEntries(steps.map((id) => [id, [calls]]));
    const { w, configure, setUp, working, execution, planes } = await open({
      ...{
        steps,
        connections: 8,
        unset: true,
        minutes: 1,
        calls: all(() => goes.promise) as never,
      },
    });
    await w.drain();
    w.clock.advance(HOUR);
    await configure();
    await setUp();
    const drained = planes(steps);
    await waitFor(() => working() === 4);
    /* Why: Any of the five can be the one that waits for a place. */
    const ready = async () => {
      const now = (await w.look()).steps;
      return steps.filter((id) => now[id] === "ready");
    };
    await waitFor(async () => (await ready()).length === 1);
    const [last] = await ready();
    w.clock.advance(50_000);
    goes.resolve(live);
    await drained;
    expect((await w.look()).state).toBe("done");
    expect((await execution(last!))!.endsBy).toBe(w.clock.now() + MINUTE);
  });

  test("a wait for a place between two looks doesn't shorten the step either", async () => {
    const steps = Array.from({ length: 5 }, (_, at) => `watch${at}`);
    const goes = held();
    const calls = Object.fromEntries(
      steps.map((id) => [id, [() => look(MINUTE), () => goes.promise]]),
    );
    const { w, remove, install, setUp, working, pass, planes } = await open({
      ...{ steps, calls, connections: 8, minutes: 2 },
    });
    await w.drain();
    const end = w.clock.now() + 2 * MINUTE;
    remove();
    await pass(MINUTE);
    w.clock.advance(HOUR);
    install();
    await setUp();
    const drained = planes(steps);
    await waitFor(() => working() === 4);
    await waitFor(async () => (await w.executions()).some(({ looksAt }) => looksAt !== null));
    goes.resolve(live);
    await drained;
    expect((await pass(10_000)).state).toBe("done");
    const ends = (await w.executions())
      .map(({ endsBy }) => endsBy! - end)
      .toSorted((a, b) => a - b);
    expect(ends).toEqual([HOUR, HOUR, HOUR, HOUR, HOUR + 10_000]);
  });

  test.each(["before its first call", "between two looks"])(
    "stopping a run that waits %s ends it, and a later setup doesn't bring it back",
    async (when) => {
      const calls = { watch: [() => look(MINUTE), () => live] };
      const between = when === "between two looks";
      const { w, remove, install, configure, pass, count, setUp } = await open({
        ...{ calls, unset: !between },
      });
      await w.drain();
      if (between) remove();
      await pass(MINUTE);
      const before = count("watch");
      expect(await w.stop()).toBe("saved");
      const stopped = await w.run();
      expect(stopped).toMatchObject({ state: "stopped", closed: "stopped" });
      if (between) install();
      else await configure();
      await setUp();
      await w.first.service.repair();
      await pass(MINUTE);
      await pass(HOUR);
      expect([await w.run(), count("watch")]).toEqual([stopped, before]);
      expect((await w.executions("step")).filter(({ endedAt }) => endedAt === null)).toEqual([]);
    },
  );
});

describe("a problem", () => {
  const refused = (paws: Say) => {
    throw paws.problem("refused", {});
  };

  test("ends the step with its words, and only a person tries again", async () => {
    const { w, pass, count, execution } = await open({ calls: { watch: [refused, () => live] } });
    const { id } = await w.run();
    expect(await w.drain()).toMatchObject({ state: "stopped", steps: { watch: "failed" } });
    await pass(HOUR);
    expect([count("watch"), await reasonOf(w)]).toEqual([1, "The deploy server refused the key"]);
    expect(await execution("watch")).toMatchObject({ state: "failed", errors: 0 });
    const words = (await w.db.run((q) => workflowWordsSteps(q, [id]))).get(id)!.get("watch")!;
    expect(words.says).toMatchObject({
      ...{ state: "refused", means: "problem", who: "admin", act: "plugin-settings", facts: {} },
    });
    expect(await w.retry("watch")).toBe("saved");
    expect((await w.drain()).state).toBe("done");
  });

  test("reaches Retry also when its words can't be saved", async () => {
    const { w, count } = await open({ calls: { watch: [refused, () => live] } });
    await failWrites(w.db, "BEFORE INSERT ON workflow_step_said");
    expect(await w.drain()).toMatchObject({ state: "stopped", steps: { watch: "failed" } });
    expect(await reasonOf(w)).toBe("The deploy server refused the key");
    expect(w.journal.join()).toContain("executions.words");
    await allowWrites(w.db);
    expect(count("watch")).toBe(1);
    expect(await w.retry("watch")).toBe("saved");
    expect((await w.drain()).state).toBe("done");
  });

  test("whose words don't fit isn't tried again either", async () => {
    const wrong = (paws: Say) => {
      throw (paws.problem as (state: string, facts: unknown) => Error)("gone", {});
    };
    const { w, pass, count } = await open({ calls: { watch: [wrong] } });
    await w.drain();
    await pass(HOUR);
    expect([count("watch"), (await w.look()).steps.watch]).toEqual([1, "failed"]);
  });
});

describe("a step that changes something outside", () => {
  const ending: Readonly<Record<string, (paws: Say) => ReturnType<typeof look>>> = {
    "looks again": () => look(5_000),
    "has an error": () => {
      throw new Error("The connection broke");
    },
    "has a problem": (paws) => {
      throw paws.problem("refused", {});
    },
  };
  test.each(Object.keys(ending))("is unclear when it %s, and never runs twice", async (how) => {
    const { w, approve, count } = await open({
      ...{ steps: [], lines: shipsAs("ship"), calls: { ship: [ending[how]!] } },
    });
    expect(await approve()).toBe("saved");
    await w.drainTries();
    await w.first.service.repair();
    await (await w.plane("two")).drain();
    w.clock.advance(HOUR);
    expect((await w.drain()).steps.ship).toBe("unclear");
    expect(count("ship")).toBe(1);
  });

  test("waits for its plugin like every other step, and then runs once", async () => {
    const { w, approve, remove, install, setUp, count } = await open({
      steps: [],
      lines: shipsAs("ship"),
    });
    await approve();
    /* Why: The execution is there already, and nothing was called yet. */
    remove();
    await w.drain();
    w.clock.advance(MINUTE);
    await w.drain();
    expect([(await w.look()).steps.ship, count("ship")]).toEqual(["running", 0]);
    install();
    await setUp();
    expect((await w.drain()).steps.ship).toBe("done");
    expect(count("ship")).toBe(1);
  });

  test("begins again after a restart that came before its call", async () => {
    const { w, approve, count } = await open({ steps: [], lines: shipsAs("ship") });
    await approve();
    await (await w.plane("stopping", w.db, AbortSignal.abort())).drain();
    expect([(await w.look()).steps.ship, count("ship")]).toEqual(["running", 0]);
    w.clock.advance(10_000);
    expect((await w.drain()).steps.ship).toBe("done");
    expect(count("ship")).toBe(1);
  });

  test("runs at most once, whenever the control plane stops", async () => {
    const { w, approve, keys } = await open({ steps: [], lines: shipsAs("ship"), starts: false });
    let at = 0;
    for (let stopped = true; stopped; at++) {
      const [id] = await w.start("pylon", "ticket", ticket("storefront", {}, `t${at}`));
      await approve(id!);
      const { db, orStopped } = dying(w.db, at);
      const weak = await orStopped(w.plane(`weak-${at}`, db));
      stopped = weak === "stopped" || (await orStopped(weak.drain())) === "stopped";
      await w.drainTries(
        async () => !["ready", "running"].includes((await w.look(id)).steps.ship!),
      );
      expect(["done", "unclear"]).toContain((await w.look(id)).steps.ship!);
      expect(keys.filter((key) => key === `${id}:ship`).length).toBeLessThanOrEqual(1);
    }
    expect(at).toBeGreaterThan(4);
  }, 120_000);
});
