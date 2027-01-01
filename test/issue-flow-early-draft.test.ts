import { afterEach, describe, expect, test } from "bun:test";
import { PULL_EXECUTION, askDeliverySteps } from "../src/db";
import { flowFile, issueWorld, labelled, workOn, type IssueWorld } from "./issue-flow-world";

const worlds: IssueWorld[] = [];
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.end();
});

const FIRST = "a".repeat(40);
const FIXED = "b".repeat(40);

/* Why: `land` is a person's step right behind the pull request, so it shows when the steps behind it begin. */
async function working() {
  const text = flowFile("ask-after").replace(/(\n {2}pr:[^\n]*) when: [a-z.]+,/, "$1");
  const world = await issueWorld({ "ask-after.yaml": text });
  worlds.push(world);
  await world.hand("A-1", labelled("A-1", "ask after"));
  await world.settle();
  const work = await workOn(world, "A-1");
  await work.begin();
  const behind = async () => {
    const { pr, land } = await work.states();
    return { pr, land };
  };
  /* Invariant: The flow looks after each thing that happened, as it does when its jobs run at once. */
  const toCloseout = async (head: string) => {
    await work.commit(head);
    await work.event("turn_ended");
    await behind();
  };
  const again = async (head: string) => {
    await work.event("reverify_requested");
    await work.commit(head);
    await behind();
  };
  return { world, work, behind, toCloseout, again };
}
const WAITS = { pr: "running", land: "open" };
const GOES_ON = { pr: "done", land: "asking" };

describe("a draft that Paws opens early for the checks in CI", () => {
  test("the step of the pull request waits for the finished one of the same commit", async () => {
    const { work, behind, toCloseout } = await working();
    await toCloseout(FIRST);
    await work.publish(FIRST, { early: true });
    await behind();
    await work.pass(FIRST);
    expect(await behind()).toEqual(WAITS);
    await work.publish(FIRST);
    expect(await behind()).toEqual(GOES_ON);
  });

  test("a new commit gets its own early draft, and the step waits for the finished one again", async () => {
    const { work, behind, toCloseout, again } = await working();
    await toCloseout(FIRST);
    await work.publish(FIRST, { early: true });
    await work.pass(FIRST);
    await work.publish(FIRST);
    expect(await behind()).toEqual(GOES_ON);
    await again(FIXED);
    await work.publish(FIXED, { early: true });
    await behind();
    await work.pass(FIXED);
    expect(await behind()).toEqual(WAITS);
    await work.publish(FIXED);
    expect(await behind()).toEqual(GOES_ON);
  });

  test("a finished one that Paws only began does not count", async () => {
    const { world, work, behind, toCloseout } = await working();
    await toCloseout(FIRST);
    await work.publish(FIRST, { early: true });
    await work.pass(FIRST);
    await world.db.transaction((q) =>
      askDeliverySteps(
        q,
        PULL_EXECUTION,
        { itemId: work.id, repository: "acme/app", branch: "paws/A-1", head: FIRST },
        world.clock.now(),
      ),
    );
    expect(await behind()).toEqual(WAITS);
  });

  test("the same commit a second time ends the wait too", async () => {
    const { work, behind, toCloseout, again } = await working();
    await toCloseout(FIRST);
    await work.pass(FIRST);
    await work.publish(FIRST);
    expect(await behind()).toEqual(GOES_ON);
    await again(FIXED);
    await work.publish(FIXED, { early: true });
    await work.pass(FIXED);
    await again(FIRST);
    await work.publish(FIRST, { early: true });
    await work.pass(FIRST);
    expect(await behind()).toEqual(WAITS);
    await work.publish(FIRST);
    expect(await behind()).toEqual(GOES_ON);
  });
});
