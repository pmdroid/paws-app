import { afterEach, expect, test } from "bun:test";
import { recordConfirmedRemoteMergeSteps, type Db } from "../src/db";
import { CommitMoved, FlowHolds, mayGoOn } from "../src/merge/flow-wait";
import { startWorkFromIssue } from "../src/work-start";
import {
  actor,
  issue,
  issueWorld,
  labelled,
  REPOSITORY,
  workOn,
  type IssueWorld,
} from "./issue-flow-world";
import { dying } from "./stopping-store";

const worlds: IssueWorld[] = [];
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.end();
});

const PASSED = "a".repeat(40);
const OTHER = "b".repeat(40);
const LANDED = "c".repeat(40);
/* Why: Every kind of step once, so each moment of each can be the last one of a control plane. */
const EVERYTHING = `title: Everything
repositories: [${REPOSITORY}]
trigger:
  - use: paws/issue
    with: { label: everything }
steps:
  triage: { use: test/plan, takes: { issue: trigger } }
  go:
    use: paws/decision
    takes: { show: triage }
    with: { choices: { go: Start work, nothing: Not now } }
  implement: { use: paws/implement, when: go.go, takes: { plan: go } }
  closeout: { use: paws/closeout, takes: { change: implement } }
  look: { use: test/look, takes: { change: closeout } }
  agent: { use: test/agent, when: look.go, takes: { change: closeout } }
  ok:
    use: paws/decision
    when: agent.go
    takes: { show: closeout }
    with: { choices: { go: Open the pull request, no: Stop here } }
  pr: { use: paws/pull-request, when: ok.go, takes: { passed: closeout } }
  land:
    use: paws/decision
    takes: { show: pr }
    with: { choices: { go: Merge it, no: Stop here } }
  merge: { use: paws/merge, when: land.go, takes: { pull: pr } }
  after: { use: test/after, takes: { merged: merge } }
`;

/* Invariant: One issue from its hand-over to its merge. The control plane that does the work stops for good after so many
 * saves, wherever that is, and another one goes on. What a person, an agent or a code host told Paws and got no answer
 * for comes a second time, as each of them does it.
 */
async function story(world: IssueWorld, key: string, saves: number) {
  const weak = dying(world.db, saves);
  let stopped = false;
  const tried = async <T>(work: Promise<T>) => {
    const came = await weak.orStopped(work);
    if (came === "stopped") stopped = true;
    return came;
  };
  const first = await tried(world.plane(`first-${key}`, { store: weak.db }));
  let next: Awaited<ReturnType<IssueWorld["plane"]>> | null = null;
  const settle = async () => {
    if (!stopped && first !== "stopped") await tried(first.settle());
    if (stopped) await (next ??= await world.plane(`next-${key}`)).settle();
  };
  const stateOf = async (step: string): Promise<string> =>
    (await world.runOf(key)).steps[step]!.state;
  /* Why: What a control plane held when it stopped is free again after its lease. Without a stop nothing may wait. */
  const until = async (step: string, state: string) => {
    await settle();
    const most = stopped ? 5 : 0;
    for (let tries = 0; tries < most && (await stateOf(step)) !== state; tries++) {
      world.clock.advance(60_000);
      await settle();
    }
    expect({ step, state: await stateOf(step) }).toEqual({ step, state });
  };
  const say = async (told: (store: Db) => Promise<unknown>, again: () => Promise<boolean>) => {
    if (!stopped && (await tried(told(weak.db))) !== "stopped") return;
    if (await again()) await told(world.db);
  };
  const press = (step: string) =>
    say(
      async (store) =>
        expect(await world.answer(key, step, "go", "bo", undefined, store)).toEqual({
          kind: "saved",
        }),
      async () => (await stateOf(step)) === "asking",
    );
  let work: Awaited<ReturnType<typeof workOn>>;
  /* Security: Whether Paws may open the pull request or merge now, for each commit. */
  const goes = async () => {
    const may = async (at: "pull" | "merge", head: string) => {
      try {
        await world.db.transaction((q) => mayGoOn(work.id, { at, head })(q));
        return true;
      } catch (error) {
        if (error instanceof FlowHolds || error instanceof CommitMoved) return false;
        throw error;
      }
    };
    return {
      pull: [await may("pull", PASSED), await may("pull", OTHER)],
      merge: [await may("merge", PASSED), await may("merge", OTHER)],
    };
  };
  const NOT_YET = { pull: [false, false], merge: [false, false] };

  const start = issue(key, { ...labelled(key, "everything"), owner: actor("bo") });
  const hand = (store: Db) =>
    startWorkFromIssue(store, start, {
      now: () => world.clock.now(),
      workUrl: (item) => `https://paws.test/issues/${item}`,
      flowsUrl: () => "https://paws.test/workflows",
    });
  await say(hand, async () => true);
  await until("go", "asking");
  expect((await world.itemOf(key)).state).toBe("proposed");
  await press("go");
  await until("implement", "running");

  work = await workOn(world, key);
  await work.begin();
  await work.commit(PASSED);
  await work.event("turn_ended");
  await until("closeout", "running");
  expect(await goes()).toEqual(NOT_YET);
  await work.pass(PASSED);
  await until("agent", "asking");
  expect(await goes()).toEqual(NOT_YET);
  await say(
    (store) => world.startMachine(key, "agent", "ada", store),
    async () => (await stateOf("agent")) === "asking",
  );
  await until("agent", "running");
  const sent = async () => (await world.runOf(key)).steps.agent!.execution!;
  const waits = stopped ? 5 : 0;
  for (let waited = 0; waited < waits; waited++) {
    world.clock.advance(20_000);
    await settle();
  }
  await say(
    async (store) => world.agentSays(await sent(), PASSED, store),
    async () => true,
  );
  await until("ok", "asking");
  expect(await goes()).toEqual(NOT_YET);
  await press("ok");
  await until("pr", "running");
  expect(await goes()).toEqual({ ...NOT_YET, pull: [true, false] });

  await work.publish(PASSED);
  await until("land", "asking");
  expect(await goes()).toEqual({ ...NOT_YET, pull: [true, false] });
  await press("land");
  await until("merge", "running");
  expect(await goes()).toEqual({ pull: [true, false], merge: [true, false] });
  await world.db.transaction((q) =>
    recordConfirmedRemoteMergeSteps(q, {
      ...{ itemId: work.id, repositoryOwner: "acme", repositoryName: "widgets" },
      ...{ pullNumber: 7, pullUrl: "https://example.test/7", mergeSha: LANDED },
      confirmedAt: world.clock.now(),
    }),
  );
  await work.event("merge_accepted");
  await until("after", "done");
  return stopped;
}

const rowsOf = async (world: IssueWorld) => {
  const all = await world.db.run((q) => q.all(q.orm.select().from(q.t.execution)));
  return all.map(({ kind, state }) => `${kind} ${state}`).sort();
};
/* Why: PGlite needs a second for each story and Postgres a third of that, so only Postgres goes through every save. */
const EACH = process.env.PAWS_TEST_DATABASE_URL ? 1 : 4;
/* Why: The test's own agent works without a command, so the turn that was held for the work is never sent. */
const ONCE = [
  ...["look done", "pull-request done", "runner cancelled"],
  ...["step done", "step done", "step done"],
];

test("a control plane that stops for good after any of its saves loses nothing and does nothing twice", async () => {
  const world = await issueWorld({ "support/everything.yaml": EVERYTHING });
  worlds.push(world);
  await world.team("support");
  await world.workflows.read();
  let stories = 0;
  for (let [saves, stopped] = [0, true]; stopped; saves += EACH, stories++) {
    const key = `A-${saves}`;
    const [looked, told, before] = [world.looked.length, world.told.length, await rowsOf(world)];
    stopped = await story(world, key, saves);

    const run = await world.runOf(key);
    expect({ key, state: run.state }).toEqual({ key, state: "done" });
    expect(new Set(Object.values(run.steps).map(({ state }) => state))).toEqual(new Set(["done"]));
    expect((await world.items()).filter((item) => item.issue?.key === key)).toHaveLength(1);
    expect(await world.runs()).toHaveLength(stories + 1);
    /* Invariant: Each step has one execution, whoever ends it. */
    expect(await rowsOf(world)).toEqual([...before, ...ONCE].sort());
    /* Why: A step that changes nothing outside may run again when nobody knows how it ended, and only then. */
    const most = stopped ? 2 : 1;
    for (const [came, what] of [
      [world.looked.slice(looked), PASSED],
      [world.told.slice(told), LANDED],
    ] as const) {
      expect(new Set(came)).toEqual(new Set([what]));
      expect(came.length).toBeLessThanOrEqual(most);
    }
  }
  expect(stories * EACH).toBeGreaterThan(30);
}, 180_000);
