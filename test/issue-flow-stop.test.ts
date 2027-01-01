import { afterEach, describe, expect, test } from "bun:test";
import { dismissWork, startWork } from "../src/work-start";
import { closeClosedIssueTasks } from "../src/loop";
import { actor, flowFile, issue, issueWorld, type IssueWorld } from "./issue-flow-world";

const worlds: IssueWorld[] = [];
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.end();
});

const ASK = flowFile("ask-first").replace("\n    with: { label: ask first }", "");
const child = (key: string) => {
  const { issue: at, brief } = issue(key);
  return { issue: at, brief, closingLine: `Closes ${key}` };
};
async function waiting() {
  const world = await issueWorld({ "default.yaml": ASK });
  worlds.push(world);
  await world.hand("A-1", { children: ["B-1", "B-2"].map(child) });
  await world.settle();
  expect(await states(world)).toEqual({ "A-1": "proposed", "B-1": "proposed", "B-2": "proposed" });
  return world;
}
const states = async (world: IssueWorld) =>
  Object.fromEntries((await world.items()).map(({ issue: one, state }) => [one!.key, state]));
/* Invariant: Nobody said yes, so Start on a sub-issue may be refused or ask, and never gives it to the agent. */
async function startChild(world: IssueWorld) {
  const { id } = await world.itemOf("B-1");
  await startWork(world.db, { actor: actor("cy"), itemId: id, now: world.clock.now() });
  await world.settle();
  return (await world.itemOf("B-1")).state;
}

describe("a parent issue that waits for its yes", () => {
  test("Stop closes the work and its sub-issues, as Not now does", async () => {
    const world = await waiting();
    expect(await world.stop("A-1", "bo")).toEqual({ kind: "saved" });
    await world.settle();
    expect(await states(world)).toEqual({
      ...{ "A-1": "cancelled", "B-1": "cancelled", "B-2": "cancelled" },
    });
  });

  test("after Stop, Start on a sub-issue doesn't get around the question", async () => {
    const world = await waiting();
    await world.stop("A-1", "bo");
    await world.settle();
    expect(await startChild(world)).not.toBe("queued");
  });

  test("after Dismiss of the parent, Start on a sub-issue doesn't get around the question", async () => {
    const world = await waiting();
    const { id } = await world.itemOf("A-1");
    const now = world.clock.now();
    expect((await dismissWork(world.db, { actor: actor("bo"), itemId: id, now })).ok).toBe(true);
    await world.settle();
    expect(await startChild(world)).not.toBe("queued");
  });

  test("after the parent was closed in the tracker, Start on a sub-issue doesn't get around the question", async () => {
    const world = await waiting();
    const now = () => world.clock.now();
    await closeClosedIssueTasks(
      world.db,
      {
        ...{ kind: "issue_closed", outcome: "cancelled", closedAtMs: now() + 1 },
        issue: {
          ...{ source: "fake", sourceName: "Fake", externalId: "id-A-1" },
          ...{ key: "A-1", organizationId: null },
        },
      },
      { now, notify: () => undefined },
    );
    await world.settle();
    expect((await world.itemOf("A-1")).state).toBe("cancelled");
    expect(await startChild(world)).not.toBe("queued");
  });
});
