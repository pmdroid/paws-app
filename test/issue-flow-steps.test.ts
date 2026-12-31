import { afterEach, describe, expect, test } from "bun:test";
import { issueWorld, workOn, type IssueWorld } from "./issue-flow-world";

const worlds: IssueWorld[] = [];
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.end();
});

const FIRST = "a".repeat(40);
const FIXED = "b".repeat(40);

async function working() {
  const world = await issueWorld(null);
  worlds.push(world);
  await world.hand("A-1");
  await world.settle();
  const work = await workOn(world, "A-1");
  const steps = async () => {
    const { implement, closeout, pr, merge } = await work.states();
    return [implement, closeout, pr, merge].join(" ");
  };
  return { ...work, steps };
}

describe("the four steps of an issue", () => {
  test("each one runs in its turn", async () => {
    const work = await working();
    expect(await work.steps()).toBe("running open open open");
    await work.begin();
    await work.commit(FIRST);
    await work.event("turn_ended");
    expect(await work.steps()).toBe("done running open open");
    await work.event("closeout_accepted");
    expect(await work.steps()).toBe("done done running open");
    await work.publish(FIRST);
    expect(await work.steps()).toBe("done done done running");
    await work.event("merge_accepted");
    expect(await work.steps()).toBe("done done done done");
  });

  test("a draft from before Closeout doesn't pass the step, and one of an older commit neither", async () => {
    const work = await working();
    await work.begin();
    await work.commit(FIRST);
    await work.publish(FIRST);
    expect(await work.steps()).toBe("running open open open");
    await work.commit(FIXED);
    await work.event("turn_ended");
    await work.event("closeout_accepted");
    expect(await work.steps()).toBe("done done running open");
    await work.publish(FIXED);
    expect(await work.steps()).toBe("done done done running");
  });

  test("work that goes back opens the steps behind it again", async () => {
    const work = await working();
    await work.begin();
    await work.commit(FIRST);
    await work.event("turn_ended");
    await work.event("closeout_accepted");
    await work.publish(FIRST);
    expect(await work.steps()).toBe("done done done running");
    await work.event("reverify_requested");
    expect(await work.steps()).toBe("done running open open");
    await work.event("closeout_accepted");
    expect(await work.steps()).toBe("done done done running");
  });

  test("work that is paused stays at its step", async () => {
    const work = await working();
    await work.begin();
    await work.commit(FIRST);
    await work.event("turn_ended");
    expect(await work.steps()).toBe("done running open open");
    await work.event("pause");
    expect(await work.steps()).toBe("done running open open");
  });
});
