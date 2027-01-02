import { afterEach, describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import {
  endWorkflowRunSteps,
  getWorkItem,
  lockWorkflowRunSteps,
  recordConfirmedRemoteMergeSteps,
  saveWorkflowRunSteps,
} from "../src/db";
import { assertRunMove, assertStepMove, RUN_MOVES, STEP_MOVES } from "../src/core";
import type { Definition } from "../src/workflows/definition";
import type { RunState, StepState } from "../src/workflows/next";
import { decide, personSteps, type Run } from "../src/workflows/runner";
import { flowFile, issueWorld, labelled, workOn, type IssueWorld } from "./issue-flow-world";
import { seed } from "./pglite-fixtures";

const STEPS = Object.keys(
  STEP_MOVES satisfies Record<StepState, readonly StepState[]>,
) as StepState[];
const RUNS = Object.keys(RUN_MOVES satisfies Record<RunState, readonly RunState[]>) as RunState[];
const pairs = <T>(all: readonly T[]) => all.flatMap((from) => all.map((to) => [from, to] as const));

/* Invariant: Written out once more, so a move that somebody adds to the table has to be added here too. */
const MOVES: Record<StepState, string> = {
  open: "ready running done failed skipped",
  ready: "open running asking done failed skipped",
  running: "open asking done failed skipped unclear",
  asking: "open ready done skipped",
  done: "open running",
  skipped: "open",
  failed: "open ready running done skipped",
  unclear: "open ready done",
};
const RUN: Record<RunState, string> = {
  running: "waiting stopped done replaced",
  waiting: "running stopped done replaced",
  stopped: "running waiting done replaced",
  done: "",
  replaced: "",
};
const may = (table: Record<string, string>, from: string, to: string) =>
  from === to || table[from]!.split(" ").includes(to);

describe("the tables", () => {
  const moved = (from: StepState, to: StepState, closed: Run["closed"] = null) =>
    assertStepMove({ id: "r1", closed, steps: { look: { state: from } } }, "look", to);

  test.each(pairs(STEPS))("a step from %s to %s", (from, to) => {
    if (may(MOVES, from, to)) moved(from, to);
    else
      expect(() => moved(from, to)).toThrow(
        `Workflow run r1: the step look can't go from ${from} to ${to}.`,
      );
    for (const closed of ["stopped", "replaced"] as const)
      if (from !== to)
        expect(() => moved(from, to, closed)).toThrow(`because the run is ${closed}.`);
  });

  test.each(pairs(RUNS))("a run from %s to %s", (from, to) => {
    const run = (closed: Run["closed"] = null) => ({ id: "r1", closed, state: from });
    if (may(RUN, from, to)) assertRunMove(run(), to);
    else
      expect(() => assertRunMove(run(), to)).toThrow(
        `Workflow run r1 can't go from ${from} to ${to}.`,
      );
    if (from !== to) expect(() => assertRunMove(run("stopped"), to)).toThrow("the run is stopped.");
  });
});

const worlds: IssueWorld[] = [];
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.end();
});
const HEAD = "a".repeat(40);
const KEY = "A-1";
const TELLS = `${flowFile("default").trimEnd()}
  after: { use: test/after, takes: { merged: merge } }
`;

async function open(text = TELLS, label?: string) {
  const world = await issueWorld({ "default.yaml": TELLS, "other.yaml": text });
  worlds.push(world);
  await world.hand(KEY, label ? labelled(KEY, label) : {});
  await world.settle();
  const work = await workOn(world, KEY);
  const { id } = await world.runOf(KEY);
  const run = () => world.runOf(KEY);
  const locked = (how: (q: Parameters<typeof lockWorkflowRunSteps>[0], run: Run) => unknown) =>
    world.db.transaction(function* (q) {
      const held = (yield* lockWorkflowRunSteps<Definition>(q, id))!;
      yield* how(q, held) as ReturnType<typeof endWorkflowRunSteps>;
    });
  return {
    ...{ world, work, id, run, locked },
    now: () => world.clock.now(),
    follow: () => world.workflows.follow(id),
    store: (name: string, state: StepState) =>
      seed(world.db, (q) =>
        q.orm
          .update(q.t.workflowStep)
          .set({ state })
          .where(and(eq(q.t.workflowStep.runId, id), eq(q.t.workflowStep.name, name))),
      ),
    /* Invariant: The work is at the merge, and the flow knows it. */
    async atMerge() {
      await work.begin();
      await work.commit(HEAD);
      await work.event("turn_ended");
      await work.pass(HEAD);
      await work.publish(HEAD);
      expect(await work.states()).toMatchObject({ pr: "done", merge: "running" });
    },
  };
}

describe("a refused move", () => {
  test("of the work's own steps leaves the whole run as it was", async () => {
    const { world, work, store, run } = await open();
    await work.begin();
    await work.commit(HEAD);
    await store("closeout", "unclear");
    const was = await run();
    await expect(work.event("turn_ended")).rejects.toThrow(
      `Workflow run ${was.id}: the step closeout can't go from unclear to running.`,
    );
    expect((await getWorkItem(world.db, work.id))!.state).toBe("running");
    expect(await run()).toEqual(was);
  });

  test("of a person leaves the whole run as it was", async () => {
    const { world, run, id } = await open(flowFile("ask-first"), "ask first");
    const was = await run();
    expect(was.steps.go!.state).toBe("asking");
    const context = await world.workflows.contextOf("workspace");
    const who = { workspaceId: "workspace", runId: id, by: "ada", seen: was.revision };
    const yes = decide(context, "go", "ada", { choice: "go", value: was.input });
    await expect(
      world.db.transaction((q) =>
        personSteps(q, context, who, (tx, held) => yes(tx, { ...held, closed: "stopped" })),
      ),
    ).rejects.toThrow("the step go can't go from asking to done, because the run is stopped.");
    expect(await run()).toEqual(was);
  });
});

describe("a run that is over", () => {
  const ends = [
    ["stopped", "stopped"],
    ["replaced", "replaced"],
    ["done", null],
  ] as const;
  test.each(ends)("%s: no step changes any more, and the run neither", async (state, closed) => {
    const { locked, run, now, work, follow } = await open();
    if (closed) await locked((q, held) => endWorkflowRunSteps(q, held, closed, "Over.", now()));
    else {
      await work.begin();
      await work.event("answer_completed");
      await follow();
    }
    const was = await run();
    expect(was).toMatchObject({ state, closed });
    const step = { ...was.steps.after!, state: "running" as const };
    await expect(
      locked((q, held) =>
        saveWorkflowRunSteps(
          q,
          held,
          { ...held, steps: { ...held.steps, implement: { state: "open" }, after: step } },
          now(),
        ),
      ),
    ).rejects.toThrow(`Workflow run ${was.id} is ${state}, so its step`);
    const other = closed === "stopped" ? "replaced" : "stopped";
    await expect(
      locked((q, held) => endWorkflowRunSteps(q, held, other, "Again.", now())),
    ).rejects.toThrow(`Workflow run ${was.id} is ${state}, so it can't become ${other}.`);
    expect(await run()).toEqual(was);
    await follow();
    expect(await run()).toEqual(was);
  });
});

describe("work that went on while the flow wasn't looking", () => {
  test("it went back from the merge and ended without a change", async () => {
    const { work, atMerge, run } = await open();
    await atMerge();
    await work.event("restart");
    await work.begin();
    await work.event("answer_completed");
    expect(await work.states()).toMatchObject({ pr: "skipped", merge: "skipped" });
    expect((await run()).state).toBe("done");
  });

  test("it was merged at the code host, and nobody knows the commit yet", async () => {
    const { world, work, atMerge, run, now } = await open();
    await atMerge();
    world.mergedAt("b".repeat(40));
    await world.db.transaction((q) =>
      recordConfirmedRemoteMergeSteps(q, {
        ...{ itemId: work.id, repositoryOwner: "acme", repositoryName: "widgets", pullNumber: 7 },
        ...{ pullUrl: "https://example.test/7", mergeSha: null, confirmedAt: now() },
      }),
    );
    await work.event("merge_accepted");
    expect(await work.states()).toMatchObject({ merge: "done", after: "done" });
    expect(world.told).toEqual(["b".repeat(40)]);
    expect((await run()).state).toBe("done");
  });

  test.each(["open", "ready", "running", "done", "skipped"] as const)(
    "it was merged while the pull request was %s",
    async (state) => {
      const { work, atMerge, store } = await open();
      await atMerge();
      await store("pr", state);
      await work.event("merge_accepted");
      expect(await work.states()).toMatchObject({ closeout: "done", pr: "done" });
    },
  );
});
