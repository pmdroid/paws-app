import { afterEach, describe, expect, test } from "bun:test";
import { listOpenQuestions } from "../src/db";
import { UsageLimitPause } from "../src/executions";
import { writeOk } from "./e2e-harness";
import { issueToMergeWorld, MOMENTS, type World } from "./issue-to-merge-world";
import { CHANGED_LINE_P1, reviewReporting } from "./loop-e2e-support";
import { answerOpenQuestion, askedQuestions } from "./start-work";

const worlds: World[] = [];
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.end();
});
async function open(...given: Parameters<typeof issueToMergeWorld>) {
  const world = await issueToMergeWorld(...given);
  worlds.push(world);
  await world.hand();
  return world;
}
const purposes = (world: World) =>
  world.launches.map(({ purpose }) => purpose).filter((purpose) => purpose !== "prepare");
/* Why: Which control plane comes to an end is the same story with one more in it. */
const WITH_A_STOP = [
  ["nobody stops", null],
  ["Paws stops for good meanwhile", 1],
] as const;

describe("what a reviewer finds is fixed before anything is opened", () => {
  const fixes: Parameters<typeof issueToMergeWorld>[0] = ({ purpose, worktree }, count) => {
    if (purpose === "review") return count === 1 ? reviewReporting([CHANGED_LINE_P1]) : null;
    if (purpose === "fix") return [writeOk(worktree, `fixed ${count}\n`), { type: "end" }];
    return null;
  };

  test("and only the commit of the fix is merged", async () => {
    const world = await open(fixes);
    await world.until(async () => purposes(world).includes("fix"));
    expect(world.github.opened).toEqual([]);
    expect(world.pushed).toEqual([]);
    await world.merged();
    expect(purposes(world)).toEqual(["implement", "review", "fix", "review"]);
    expect(world.pushed).toHaveLength(1);
    expect(await world.file("ok.txt")).toBe("fixed 1\n");
  }, 60_000);

  test("also when Paws stops for good while the second review runs", async () => {
    const world = await open(fixes);
    world.stopAt("the review runs", 1);
    await world.merged();
    expect(world.planes()).toBe(2);
    expect(purposes(world).filter((purpose) => purpose === "fix")).toHaveLength(1);
    expect(await world.file("ok.txt")).toBe("fixed 1\n");
  }, 60_000);
});

describe("a question of the agent holds the work until a person answers", () => {
  test.each(WITH_A_STOP)(
    "%s",
    async (_, stops) => {
      const world = await open(({ purpose }, count) =>
        purpose === "implement" && count === 1
          ? [
              { type: "ask_team", question: "Include archived rows?", options: ["yes", "no"] },
              { type: "end" },
            ]
          : null,
      );
      await world.until(async () => (await listOpenQuestions(world.db)).length === 1);
      if (stops) await world.another();
      /* Why: Long enough for everything that Paws would do by itself. */
      for (let looks = 0; looks < 20; looks++) await world.plane().tick();
      expect(purposes(world)).toEqual(["implement"]);
      expect(world.pushed).toEqual([]);
      expect(await answerOpenQuestion(world.plane().orchestrator, world.db, "yes")).toBe(
        "answered",
      );
      await world.merged();
      expect(purposes(world)).toEqual(["implement", "implement", "review"]);
      expect(await askedQuestions(world.db)).toMatchObject([{ status: "answered", answer: "yes" }]);
    },
    60_000,
  );
});

/* Why: The limit comes as the runners' side reports it, to everyone who asks before it is over. How a runner finds it
 * out is tested with the runners.
 */
describe("an agent at its usage limit waits and then goes on by itself", () => {
  const WAIT = 2 * 3_600_000;
  test.each(WITH_A_STOP)(
    "%s",
    async (_, stops) => {
      let until = 0;
      const world: World = await open(({ purpose }) => {
        if (purpose !== "implement") return null;
        until ||= world.clock.now() + WAIT;
        if (world.clock.now() >= until) return null;
        throw new UsageLimitPause("claude", until, until, null);
      });
      const asked = () => world.launches.filter(({ purpose }) => purpose === "implement");
      await world.until(async () => asked().length > 0);
      if (stops) await world.another();
      await world.merged();
      const worked = asked().filter(({ at }) => at >= until);
      expect(worked).toHaveLength(1);
      expect(worked[0]!.plane).toBe(asked()[0]!.plane + (stops ?? 0));
      expect(asked().length).toBeLessThan(12);
      expect(await askedQuestions(world.db)).toEqual([]);
    },
    60_000,
  );
});

/* Invariant: What had already left Paws counts, and after that nothing more is pushed, opened or merged. */
const AFTER_STOP = {
  "the agent works": { pushed: 0, opened: 0, merged: 0 },
  "the review runs": { pushed: 0, opened: 0, merged: 0 },
  "before the push": { pushed: 1, opened: 0, merged: 0 },
  "after the push": { pushed: 1, opened: 0, merged: 0 },
  "before the pull request": { pushed: 1, opened: 1, merged: 0 },
  "after the pull request": { pushed: 1, opened: 1, merged: 0 },
  "before the merge": { pushed: 1, opened: 1, merged: 1 },
  "after the merge": { pushed: 1, opened: 1, merged: 1 },
} satisfies Record<(typeof MOMENTS)[number], object>;

describe("a person presses Stop", () => {
  const ended = async (world: World, last: { pushed: number; opened: number; merged: number }) => {
    const over = last.merged ? "merged" : "cancelled";
    await world.until(async () => (await world.work()).state === over);
    const began = world.launches.length;
    /* Why: Long enough for everything that Paws would do by itself. */
    for (let looks = 0; looks < 20; looks++) await world.plane().tick();
    expect(world.launches).toHaveLength(began);
    expect({
      pushed: world.pushed.length,
      opened: world.github.opened.length,
      merged: world.github.merged.length,
    }).toEqual(last);
    await world.until(
      async () => (await world.flow()).state === (last.merged ? "done" : "stopped"),
    );
    const all = await world.db.run((q) => q.all(q.orm.select().from(q.t.execution)));
    expect(all.filter(({ endedAt }) => endedAt === null)).toEqual([]);
  };

  test.each([...MOMENTS])(
    "%s",
    async (moment) => {
      const world = await open();
      world.pressStopAt(moment);
      await ended(world, AFTER_STOP[moment]);
      expect(world.planes()).toBe(1);
    },
    60_000,
  );

  test.each([
    ["the agent works", { pushed: 0, opened: 0, merged: 0 }],
    ["before the push", { pushed: 0, opened: 0, merged: 0 }],
    ["before the pull request", { pushed: 1, opened: 0, merged: 0 }],
    ["before the merge", { pushed: 1, opened: 1, merged: 0 }],
    ["after the merge", { pushed: 1, opened: 1, merged: 1 }],
  ] as const)(
    "%s, and Paws is gone at that moment",
    async (moment, last) => {
      const world = await open();
      world.pressStopAt(moment, { dies: true });
      await ended(world, last);
      expect(world.planes()).toBe(2);
    },
    60_000,
  );
});
