import { afterEach, describe, expect, test } from "bun:test";
import {
  beginExecutionSteps,
  claimNextJob,
  EXECUTION_QUEUE,
  executionSteps,
  saveExecutionSteps,
} from "../src/db";
import { CommitMoved, FlowHolds, mayGoOn } from "../src/merge/flow-wait";
import { issueWorld, labelled, REPOSITORY, workOn, type IssueWorld } from "./issue-flow-world";

const worlds: IssueWorld[] = [];
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.end();
});

const [A, B] = ["a".repeat(40), "b".repeat(40)] as const;
const KEY = "S-1";
type Kind = "plugin" | "agent" | "person";
type Place = "pull" | "merge";
const USES = {
  pull: { plugin: "test/look", agent: "test/agent", person: "paws/decision" },
  merge: { plugin: "test/look-pull", agent: "test/agent-pull", person: "paws/decision" },
} as const;

/* Invariant: One step of this kind for each name, one after another, and the pull request or the merge waits for the last one. */
function flowOf(kind: Kind, at: Place, names: readonly string[]) {
  const from = at === "pull" ? "closeout" : "pr";
  const checks = names.map((name, place) => {
    const port = kind === "person" ? "show" : "change";
    const words = kind === "person" ? ", with: { choices: { go: Go on, no: Stop } }" : "";
    const when = place ? `, when: ${names[place - 1]}.go` : "";
    return `  ${name}: { use: ${USES[at][kind]}, takes: { ${port}: ${from} }${when}${words} }\n`;
  });
  const waits = `, when: ${names.at(-1)}.go`;
  return `title: Stale
repositories: [${REPOSITORY}]
trigger:
  - use: paws/issue
    with: { label: ask after }
steps:
  implement: { use: paws/implement, takes: { plan: trigger } }
  closeout: { use: paws/closeout, takes: { change: implement } }
${at === "pull" ? checks.join("") : ""}  pr: { use: paws/pull-request, takes: { passed: closeout }${at === "pull" ? waits : ""} }
${at === "merge" ? checks.join("") : ""}  merge: { use: paws/merge, takes: { pull: pr }${at === "merge" ? waits : ""} }
`;
}

async function open(kind: Kind, at: Place, names = ["check"], connections = 1) {
  const world = await issueWorld(
    { "support/stale.yaml": flowOf(kind, at, names) },
    { connections },
  );
  worlds.push(world);
  await world.team("support");
  await world.workflows.read();
  return { world, other: await world.plane("two"), ...(await begun(world, kind, at)) };
}

async function begun(world: IssueWorld, kind: Kind, at: Place, key = KEY) {
  await world.hand(key, labelled(key, "ask after"));
  await world.settle();
  const work = await workOn(world, key);
  await work.begin();
  await work.commit(A);
  await work.event("turn_ended");
  const { id } = await world.runOf(key);
  const execution = async (step = "check") => (await world.runOf(key)).steps[step]!.execution!;
  return {
    ...work,
    execution,
    run: () => world.runOf(key),
    notice: () => world.workflows.follow(id),
    /* Invariant: Closeout lets this commit pass, and the flow doesn't know it yet. */
    accept: work.pass,
    /* Invariant: The flow comes to the step for this commit, which waits for its answer. */
    async reach(commit: string, step = "check") {
      await work.pass(commit);
      if (at === "merge") await work.publish(commit);
      await work.states();
      if (kind === "agent" && (await world.runOf(key)).steps[step]!.state === "asking") {
        expect(await world.startMachine(key, step)).toEqual({ kind: "saved" });
        await work.states();
      }
    },
    /* Security: Whether Paws may open a pull request or merge with this commit now, asked as the call itself asks it. */
    async goes(head: string) {
      try {
        await world.db.transaction((q) => mayGoOn(work.id, { at, head })(q));
        return true;
      } catch (error) {
        if (error instanceof FlowHolds || error instanceof CommitMoved) return false;
        throw error;
      }
    },
  };
}
type Opened = Awaited<ReturnType<typeof open>>;

const none = async ({ goes }: Pick<Opened, "goes">) =>
  expect([await goes(A), await goes(B)]).toEqual([false, false]);
const only = async ({ goes }: Pick<Opened, "goes">, head: string) =>
  expect([await goes(A), await goes(B)]).toEqual([head === A, head === B]);
const givesOf = async ({ run }: Opened, step = "check") =>
  (await run()).steps[step]!.gives as { commit?: string; value?: { commit: string } } | undefined;
const saidOf = async (at: Opened, step?: string) => {
  const gives = await givesOf(at, step);
  return gives?.value?.commit ?? gives?.commit;
};

const places: Place[] = ["pull", "merge"];
const noticed = [
  ["before the flow noticed the next one", false],
  ["after the flow noticed the next one", true],
] as const;

describe.each(places)("an answer about an older commit, before the %s", (at) => {
  describe.each(noticed)("%s", (_, after) => {
    test("of a plugin's step", async () => {
      const w = await open("plugin", at);
      w.world.whileLooking(async () => {
        await w.accept(B);
        if (after) await w.other.workflows.follow((await w.run()).id);
        await none(w);
      });
      await w.reach(A);
      if (at === "merge") await w.reach(B);
      expect(w.world.looked).toEqual([A, B]);
      expect(await saidOf(w)).toBe(B);
      await only(w, B);
    });

    test("of an agent on a machine", async () => {
      const w = await open("agent", at);
      await w.reach(A);
      const old = await w.execution();
      expect((await w.world.db.run((q) => executionSteps(q, old)))!.state).toBe("away");
      await w.accept(B);
      if (after) await w.notice();
      await none(w);
      await w.world.agentSays(old, A);
      await none(w);
      await w.reach(B);
      await none(w);
      const next = await w.execution();
      expect(next).not.toBe(old);
      expect(await w.world.agentSays(old, A)).not.toBe("saved");
      expect(await w.world.agentSays(next, B)).toBe("saved");
      await w.states();
      expect(await saidOf(w)).toBe(B);
      await only(w, B);
    });

    test("of a person", async () => {
      const w = await open("person", at);
      await w.reach(A);
      const old = await w.run();
      await w.accept(B);
      if (after) await w.notice();
      expect(await w.world.answer(KEY, "check", "go", "bo", old)).toMatchObject({
        kind: "refused",
      });
      await none(w);
      await w.reach(B);
      expect(await w.world.answer(KEY, "check", "go", "bo", old)).toMatchObject({
        kind: "refused",
      });
      await none(w);
      await w.world.answer(KEY, "check", "go");
      expect(await saidOf(w)).toBe(B);
      await only(w, B);
    });
  });

  const answer = async (w: Opened, kind: Kind, commit: string, step = "check") => {
    if (kind === "agent") await w.world.agentSays(await w.execution(step), commit);
    if (kind === "person") await w.world.answer(KEY, step, "go");
    await w.states();
  };

  test.each<Kind>(["plugin", "agent", "person"])(
    "that a %s gave in time doesn't count for the next commit, whoever comes first",
    async (kind) => {
      const w = await open(kind, at);
      await w.reach(A);
      await answer(w, kind, A);
      await only(w, A);
      await w.accept(B);
      await none(w);
      await w.reach(B);
      if (kind !== "plugin") await none(w);
      await answer(w, kind, B);
      expect(await saidOf(w)).toBe(B);
      await only(w, B);
    },
  );

  test.each<Kind>(["agent", "person"])(
    "of two steps in a row by a %s: both begin again",
    async (kind) => {
      const w = await open(kind, at, ["first", "second"]);
      await w.reach(A, "first");
      await answer(w, kind, A, "first");
      await w.reach(A, "second");
      const seen = await w.run();
      expect(seen.steps).toMatchObject({ first: { state: "done" } });
      const old = seen.steps.second!.execution;
      await w.accept(B);
      if (old) await w.world.agentSays(old, A);
      else await w.world.answer(KEY, "second", "go", "bo", seen);
      await none(w);
      await w.reach(B, "first");
      expect((await w.run()).steps).toMatchObject({ second: { state: "open" } });
      await none(w);
      await answer(w, kind, B, "first");
      await none(w);
      await w.reach(B, "second");
      await answer(w, kind, B, "second");
      await only(w, B);
    },
  );

  test.each<Kind>(["agent", "person"])(
    "of a %s counts for the same commit when it comes back, but only as long as nothing began again",
    async (kind) => {
      const w = await open(kind, at);
      await w.reach(A);
      await answer(w, kind, A);
      await w.accept(B);
      await w.accept(A);
      await w.notice();
      await only(w, A);
      await w.accept(B);
      await w.notice();
      await w.accept(A);
      await w.notice();
      if (at === "merge") await w.publish(A);
      await w.states();
      await none(w);
      await w.reach(A);
      await answer(w, kind, A);
      await only(w, A);
    },
  );
});

test("a plugin's second attempt, after the first one was lost, and the late first one count for nothing", async () => {
  const w = await open("plugin", "pull");
  const { db, clock } = w.world;
  await w.accept(A);
  await w.notice();
  const claim = { queues: [EXECUTION_QUEUE], workerId: "slow", now: clock.now() };
  const job = (await claimNextJob(db, claim))!;
  const { execution: id } = job.payload as { execution: string };
  const slow = (await db.transaction((q) => beginExecutionSteps(q, job, id, claim.now)))!;
  clock.advance(10 * 60_000);
  w.world.whileLooking(() => w.accept(B));
  await w.states();
  clock.advance(10_000);
  await w.states();
  const late = { result: { gives: { commit: A }, choice: "go" } };
  await db.transaction((q) =>
    saveExecutionSteps(q, { job, id, starts: slow.starts }, late, clock.now()),
  );
  await w.states();
  expect(w.world.looked).toEqual([A, B]);
  expect(await saidOf(w)).toBe(B);
  await only(w, B);
});

test("a pull request call for an older commit that ends late says nothing about the next one", async () => {
  const w = await open("person", "merge");
  await w.accept(A);
  await w.states();
  await w.accept(B);
  await w.publish(A);
  expect(await w.states()).toMatchObject({ pr: "running", check: "open", merge: "open" });
  await none(w);
  await w.publish(B);
  expect(await w.states()).toMatchObject({ pr: "done", check: "asking" });
  await none(w);
});

test("two control planes: an answer, a new commit and the call at once never let the old answer count", async () => {
  const w = await open("agent", "pull", ["check"], 8);
  const planes = [w.other, await w.world.plane("three")];
  for (let round = 0; round < (process.env.PAWS_TEST_DATABASE_URL ? 10 : 2); round++) {
    const at = { ...w, ...(await begun(w.world, "agent", "pull", `R-${round}`)) };
    await at.reach(A);
    const old = await at.execution();
    const { id } = await at.run();
    const [, , , , forNext] = await Promise.all([
      w.world.agentSays(old, A),
      at.accept(B),
      ...planes.map(({ workflows }) => workflows.follow(id)),
      at.goes(B),
      at.goes(A),
    ]);
    expect(forNext).toBe(false);
    await none(at);
    await Promise.all(planes.map((plane) => plane.settle()));
    await none(at);
    expect((await at.run()).steps.check!.gives).toBeUndefined();
  }
}, 60_000);
