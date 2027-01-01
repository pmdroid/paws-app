import { afterEach, describe, expect, test } from "bun:test";
import { askedQuestions } from "./start-work";
import { issueToMergeWorld, LABEL, MOMENTS, type World } from "./issue-to-merge-world";

const worlds: World[] = [];
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.end();
});
async function open(...given: Parameters<typeof issueToMergeWorld>) {
  const world = await issueToMergeWorld(...given);
  worlds.push(world);
  return world;
}

describe("an issue goes to its merge by itself, with the default flow", () => {
  test("without a stop", async () => {
    const world = await open();
    expect(await world.hand()).toEqual({ kind: "started" });
    expect(await world.flow()).toMatchObject({ workflow: "default", why: "default" });
    await world.merged();
    expect(await askedQuestions(world.db)).toEqual([]);
    expect(world.launches.map(({ purpose }) => purpose)).toEqual([
      ...["prepare", "prepare", "implement", "review"],
    ]);
    expect(world.planes()).toBe(1);
  }, 60_000);

  test.each([...MOMENTS])(
    "when Paws stops for good: %s",
    async (moment) => {
      const world = await open();
      world.stopAt(moment);
      await world.hand();
      await world.merged();
      expect(await askedQuestions(world.db)).toEqual([]);
      expect(world.planes()).toBe(2);
    },
    60_000,
  );
});

describe("an issue with a label takes its own flow, which asks twice", () => {
  /* Why: What the agents do is the same with any flow. The questions stand before the pull request and the merge. */
  test.each([...MOMENTS.slice(4)])(
    "when Paws stops for good: %s",
    async (moment) => {
      const world = await open();
      world.stopAt(moment);
      await world.hand([LABEL]);
      expect(await world.flow()).toMatchObject({ workflow: "ask-after", why: "label" });
      await world.until(async () => (await world.stateOf("ok")) === "asking");
      expect(world.github.opened).toEqual([]);
      expect(await world.answer("ok")).toEqual({ kind: "saved" });
      await world.until(async () => (await world.stateOf("land")) === "asking");
      expect(world.github.merged).toEqual([]);
      expect(await world.answer("land")).toEqual({ kind: "saved" });
      await world.merged();
      expect(await askedQuestions(world.db)).toEqual([]);
      expect(world.planes()).toBe(2);
    },
    60_000,
  );
});
