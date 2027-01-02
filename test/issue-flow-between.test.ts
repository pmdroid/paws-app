import { afterEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  applyWorkCommand,
  beginExecutionSteps,
  claimNextJob,
  enqueueJob,
  EXECUTION_QUEUE,
  FLOW_QUEUE,
  listJobs,
  recordCarriedAccept,
  recordConfirmedRemoteMergeSteps,
} from "../src/db";
import { JOB_KIND } from "../src/core";
import { itemFlowSteps } from "../src/issue-flows";
import { flowFile, issueWorld, labelled, workOn, type IssueWorld } from "./issue-flow-world";
import { addedThroughMcp } from "./mcp-origin";
import { seed } from "./pglite-fixtures";

const worlds: IssueWorld[] = [];
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.end();
});

const FIRST = "a".repeat(40);
const FIXED = "b".repeat(40);
const LANDED = "c".repeat(40);
const MOVED = "The run went on. Look at it again.";
const WENT_ON = "The work went on, so this no longer counts. Look at it again.";
const LATER = 900_000;

async function open(text = flowFile("ask-after"), connections = 1) {
  const world = await issueWorld({ "ask-after.yaml": text }, { connections });
  worlds.push(world);
  return world;
}
async function asked(world: IssueWorld, key = "A-1") {
  await world.hand(key, labelled(key, "ask after"));
  await world.settle();
  const work = await workOn(world, key);
  await work.begin();
  await work.commit(FIRST);
  await work.event("turn_ended");
  await work.states();
  await work.pass(FIRST);
  await enqueueJob(world.db, {
    ...{ queue: JOB_KIND.merge, jobKey: `merge:${key}`, payload: { itemId: work.id } },
    ...{ now: world.clock.now(), runAt: world.clock.now() + LATER },
  });
  return {
    ...work,
    async mergeJobRuns() {
      const jobs = await listJobs(world.db);
      const now = world.clock.now();
      const due = jobs.some(({ jobKey, runAt }) => jobKey === `merge:${key}` && runAt <= now);
      await seed(world.db, (q) =>
        q.orm
          .update(q.t.job)
          .set({ runAt: now + LATER })
          .where(eq(q.t.job.jobKey, `merge:${key}`)),
      );
      return due;
    },
    async merged() {
      await world.db.transaction((q) =>
        recordConfirmedRemoteMergeSteps(q, {
          ...{ itemId: work.id, repositoryOwner: "acme", repositoryName: "widgets" },
          ...{ pullNumber: 7, pullUrl: "https://example.test/7", mergeSha: LANDED },
          confirmedAt: world.clock.now(),
        }),
      );
      await work.event("merge_accepted");
    },
  };
}

const CLOSED = {
  ...{ implement: "done", closeout: "done" },
  ...{ pr: "open", land: "open", merge: "open" },
} as const;

describe("a decision after Closeout and one after the pull request", () => {
  test("each holds exactly its step, and its yes wakes the merge job", async () => {
    const world = await open();
    const work = await asked(world);
    expect(await work.states()).toEqual({ ...CLOSED, ok: "asking", after: "open" });
    expect((await world.runOf("A-1")).steps.closeout!.gives).toMatchObject({ commit: FIRST });
    expect((await work.hold("pull", FIRST))?.message).toBe(
      'Closeout passed. Waiting for a person to decide in the workflow "Ask before the pull request and the merge".',
    );
    await work.mergeJobRuns();
    expect(await work.mergeJobRuns()).toBe(false);
    expect(await world.answer("A-1", "ok", "go")).toEqual({ kind: "saved" });
    expect(await work.mergeJobRuns()).toBe(true);
    expect(await work.hold("pull", FIRST)).toBeNull();
    expect(await work.hold("pull", FIXED)).not.toBeNull();
    expect(await work.hold("merge", FIRST)).not.toBeNull();
    await work.publish(FIRST);
    expect(await work.states()).toMatchObject({ pr: "done", land: "asking", merge: "open" });
    expect((await world.runOf("A-1")).steps.pr!.gives).toMatchObject({
      ...{ commit: FIRST, link: "https://example.test/7" },
    });
    await world.answer("A-1", "land", "go", "cy");
    expect(await work.hold("merge", FIRST)).toBeNull();
    await work.merged();
    expect(await work.states()).toMatchObject({ merge: "done", after: "done" });
    expect(world.told).toEqual([LANDED]);
  });

  test("a new commit asks again, and the button under the old one is refused", async () => {
    const world = await open();
    const work = await asked(world);
    await work.states();
    const old = await world.runOf("A-1");
    await world.answer("A-1", "ok", "go");
    await work.publish(FIRST);
    await work.states();
    const land = await world.runOf("A-1");
    await work.event("reverify_requested");
    await work.pass(FIXED);
    expect(await world.answer("A-1", "land", "go", "bo", land)).toEqual({
      ...{ kind: "refused", reason: MOVED },
    });
    const between = await world.runOf("A-1");
    expect(await world.answer("A-1", "land", "go", "bo", between)).toEqual({
      ...{ kind: "refused", reason: WENT_ON },
    });
    expect(await work.states()).toEqual({ ...CLOSED, ok: "asking", after: "open" });
    expect((await world.runOf("A-1")).steps.ok).toEqual({ state: "asking" });
    expect(await world.answer("A-1", "ok", "go", "bo", old)).toMatchObject({ kind: "refused" });
    expect(await work.hold("pull", FIXED)).not.toBeNull();
    await world.answer("A-1", "ok", "go");
    expect(await work.hold("pull", FIXED)).toBeNull();
  });

  test("a commit that passes while the work stays in the merge queue is asked about too", async () => {
    const world = await open();
    const work = await asked(world);
    await work.states();
    await world.answer("A-1", "ok", "go");
    await work.pass(FIXED);
    expect(await work.hold("pull", FIXED)).toMatchObject({
      message: "Its workflow looks at the new commit.",
    });
    expect(await work.states()).toMatchObject({ ok: "asking", pr: "open" });
  });

  test("the same commit keeps its yes when Closeout only looks again", async () => {
    const world = await open();
    const work = await asked(world);
    await work.states();
    await world.answer("A-1", "ok", "go");
    await work.event("reverify_requested");
    expect(await work.states()).toMatchObject({ closeout: "running", ok: "done", pr: "open" });
    expect(await work.hold("pull", FIRST)).not.toBeNull();
    await work.pass(FIRST);
    expect(await work.states()).toMatchObject({ closeout: "done", ok: "done", pr: "running" });
  });

  test("an open question closes while the agent works again", async () => {
    const world = await open();
    const work = await asked(world);
    await work.states();
    await work.event("reverify_requested");
    expect(await world.answer("A-1", "ok", "go")).toMatchObject({ kind: "refused" });
    expect(await work.states()).toMatchObject({ closeout: "running", ok: "open", pr: "open" });
  });
});

describe("the pages", () => {
  test("say what the work waits for and what a person says yes to", async () => {
    const world = await open();
    const work = await asked(world);
    await work.states();
    const waits = () => world.db.run((q) => itemFlowSteps(q, work.id));
    expect((await waits())?.waits).toEqual([{ step: "ok", reason: null }]);
    const buttons = [{ choice: "go" }, { choice: "no" }];
    const commit = { label: "Commit", text: FIRST };
    const page = await world.page("A-1");
    expect(page).toMatchObject({ state: "waiting", asks: [{ step: "ok", form: null, buttons }] });
    expect(page.asks[0]!.show.parts).toContainEqual(expect.objectContaining(commit));

    await world.answer("A-1", "ok", "go");
    expect((await waits())?.waits).toBeNull();
    await work.publish(FIRST);
    await work.states();
    const [land] = (await world.page("A-1")).asks;
    expect(land).toMatchObject({ step: "land", buttons });
    expect(land!.show.parts).toContainEqual(expect.objectContaining(commit));
  });
});

/* Why: The merge lane puts an accepted change on a newer main by itself, which gives it another commit. */
describe("a yes after the merge lane moved the same change onto a newer main", () => {
  async function moved(outside: boolean) {
    const world = await open();
    const work = await asked(world);
    if (outside) await addedThroughMcp(world.db, work.id);
    await work.states();
    await world.answer("A-1", "ok", "go");
    await work.states();
    expect(await work.hold("pull", FIRST)).toBeNull();
    const carried = { itemId: work.id, head: FIXED, acceptedHead: FIRST, base: LANDED };
    await recordCarriedAccept(world.db, { ...carried, now: world.clock.now() });
    await work.commit(FIXED);
    return {
      ...work,
      async states() {
        await world.workflows.follow((await world.runOf("A-1")).id);
        return work.states();
      },
    };
  }

  test("still counts", async () => {
    const work = await moved(false);
    expect(await work.hold("pull", FIXED)).toBeNull();
    expect(await work.states()).toMatchObject({ ok: "done", pr: "running" });
    expect(await work.hold("pull", FIXED)).toBeNull();
    expect(await work.hold("pull", LANDED)).not.toBeNull();
  });

  test("counts no more for work that came from outside, and the person is asked again", async () => {
    const work = await moved(true);
    expect(await work.hold("pull", FIXED)).not.toBeNull();
    expect(await work.states()).toMatchObject({ ok: "asking", pr: "open" });
    expect(await work.hold("pull", FIXED)).not.toBeNull();
  });
});

describe("how work that waits for a person ends", () => {
  test("a no stops the work, and nothing is merged", async () => {
    const world = await open();
    const work = await asked(world);
    await work.states();
    expect(await world.answer("A-1", "ok", "no")).toEqual({ kind: "saved" });
    expect((await world.itemOf("A-1")).state).toBe("cancelled");
    expect(await work.states()).toMatchObject({
      pr: "skipped",
      merge: "skipped",
      after: "skipped",
    });
    const run = await world.runOf("A-1");
    expect(run).toMatchObject({ state: "done", closed: null });
    expect(run.steps.merge!.reason).toBe("Nothing was merged.");
    expect(world.told).toEqual([]);
  });

  test("a merge by hand closes the question and ends the run as merged", async () => {
    const world = await open();
    const work = await asked(world);
    await work.states();
    const old = await world.runOf("A-1");
    await work.merged();
    expect(await world.answer("A-1", "ok", "no", "bo", old)).toMatchObject({ kind: "refused" });
    expect(await work.states()).toMatchObject({ ok: "skipped", land: "skipped", merge: "done" });
    expect((await world.itemOf("A-1")).state).toBe("merged");
    expect(world.told).toEqual([LANDED]);
    expect(await world.runOf("A-1")).toMatchObject({ state: "done" });
  });

  test("the work keeps its own Stop, which closes the question", async () => {
    const world = await open();
    const work = await asked(world);
    await work.states();
    expect(await world.stop("A-1")).toMatchObject({
      ...{ kind: "refused", reason: expect.stringContaining("on the page of the work") },
    });
    const now = world.clock.now();
    const stop = { type: "stop", itemId: work.id, source: "dashboard", requestedAt: now } as const;
    expect(await applyWorkCommand(world.db, stop, now)).toMatchObject({ applied: true });
    expect(await world.answer("A-1", "ok", "go")).toMatchObject({ kind: "refused" });
    expect(await world.runOf("A-1")).toMatchObject({ closed: "stopped" });
    expect(await work.hold("pull", FIRST)).not.toBeNull();
  });

  test("a Stop after the yes takes the yes back", async () => {
    const world = await open();
    const work = await asked(world);
    await work.states();
    await world.answer("A-1", "ok", "go");
    expect(await work.states()).toMatchObject({ pr: "running" });
    expect(await work.hold("pull", FIRST)).toBeNull();
    const now = world.clock.now();
    const stop = { type: "stop", itemId: work.id, source: "dashboard", requestedAt: now } as const;
    expect(await applyWorkCommand(world.db, stop, now)).toMatchObject({ applied: true });
    await work.states();
    expect((await work.hold("pull", FIRST))?.message).toContain("was stopped");
  });
});

describe("a step between them that isn't a question", () => {
  const CHECKED = flowFile("ask-after")
    .replace("  ok:\n    use: paws/decision\n", "  ok:\n    use: test/look\n")
    .replace("takes: { show: closeout }\n", "takes: { change: closeout }\n")
    .replace(/ {4}with: \{ choices: \{ go: Open the pull request.*\n/, "");

  test("the work waits for one that failed, says so and goes on after Retry", async () => {
    const world = await open(CHECKED);
    world.lookFails(true);
    const work = await asked(world);
    expect(await work.states()).toMatchObject({ ok: "failed", pr: "open" });
    expect((await work.hold("pull", FIRST))?.message).toContain("the step ok of the workflow");
    world.lookFails(false);
    expect(await world.retry("A-1", "ok")).toEqual({ kind: "saved" });
    expect(await work.states()).toMatchObject({ ok: "done", pr: "running" });
    expect(await work.hold("pull", FIRST)).toBeNull();
  });

  test("a new commit runs it again", async () => {
    const world = await open(CHECKED);
    const work = await asked(world);
    expect(await work.states()).toMatchObject({ ok: "done", pr: "running" });
    await work.pass(FIXED);
    expect(await work.states()).toMatchObject({ ok: "done", pr: "running" });
    expect(world.looked).toEqual([FIRST, FIXED]);
  });

  test("goes on by itself when Paws was killed in it and away for longer than its limit", async () => {
    const world = await open(CHECKED);
    const work = await asked(world);
    await world.workflows.follow((await world.runOf("A-1")).id);
    const claim = { queues: [EXECUTION_QUEUE], workerId: "killed", now: world.clock.now() };
    const job = (await claimNextJob(world.db, claim))!;
    const { execution } = job.payload as { execution: string };
    await world.db.transaction((q) => beginExecutionSteps(q, job, execution, claim.now));
    world.clock.advance(10 * 60_000);
    expect(await work.states()).toMatchObject({ ok: "running", pr: "open" });
    world.clock.advance(10_000);
    expect(await work.states()).toMatchObject({ ok: "done", pr: "running" });
    expect(world.looked).toEqual([FIRST]);
  });

  test("what it says about a commit that changed meanwhile doesn't count", async () => {
    const world = await open(CHECKED);
    const other = await world.plane("two");
    const work = await asked(world);
    const { id } = await world.runOf("A-1");
    world.whileLooking(async () => {
      await work.pass(FIXED);
      await other.workflows.follow(id);
    });
    expect(await work.states()).toMatchObject({ ok: "done", pr: "running" });
    expect(world.looked).toEqual([FIRST, FIXED]);
    expect((await world.runOf("A-1")).steps.ok!.gives).toEqual({ commit: FIXED });
  });

  test("a merge by hand ends a look that still runs, and what it says changes nothing", async () => {
    const world = await open(CHECKED);
    const other = await world.plane("two");
    const work = await asked(world);
    const { id } = await world.runOf("A-1");
    const looks = async () => {
      const rows = await world.db.run((q) => q.all(q.orm.select().from(q.t.execution)));
      return rows.flatMap(({ input, state }) =>
        (input as { step?: string }).step === "ok" ? [state] : [],
      );
    };
    let during: string[] = [];
    world.whileLooking(async () => {
      await work.merged();
      await other.workflows.follow(id);
      during = await looks();
    });
    expect(await work.states()).toMatchObject({ ok: "skipped", merge: "done" });
    expect(during).toEqual(["cancelled"]);
    expect(await looks()).toEqual(["cancelled"]);
  });
});

test("a wake that got lost after Closeout, and one after a new commit, are repaired", async () => {
  const world = await open();
  const work = await asked(world);
  const lose = () =>
    seed(world.db, (q) => q.orm.delete(q.t.job).where(eq(q.t.job.queue, FLOW_QUEUE)));
  await lose();
  world.clock.advance(61_000);
  await world.workflows.repair();
  expect(await work.states()).toMatchObject({ ok: "asking" });
  await world.answer("A-1", "ok", "go");
  await work.pass(FIXED);
  await lose();
  expect(await work.states()).toMatchObject({ ok: "done" });
  world.clock.advance(61_000);
  await world.workflows.repair();
  expect(await work.states()).toMatchObject({ ok: "asking" });
  const { revision } = await world.runOf("A-1");
  world.clock.advance(61_000);
  await world.workflows.repair();
  expect((await world.runOf("A-1")).revision).toBe(revision);
});

test("two control planes: a press, a new commit and wakes at once never let the old yes count", async () => {
  const world = await open(undefined, 8);
  const planes = [await world.plane("two"), await world.plane("three")];
  for (let round = 0; round < (process.env.PAWS_TEST_DATABASE_URL ? 10 : 2); round++) {
    const key = `R-${round}`;
    const work = await asked(world, key);
    await work.states();
    const run = await world.runOf(key);
    await Promise.all([
      world.answer(key, "ok", "go", "bo", run),
      work.pass(FIXED),
      ...planes.map(({ workflows }) => workflows.follow(run.id)),
      work.hold("pull", FIXED),
    ]);
    await Promise.all(planes.map((plane) => plane.settle()));
    expect(await work.states()).toMatchObject({ closeout: "done", ok: "asking", pr: "open" });
    expect(await work.hold("pull", FIRST)).not.toBeNull();
    expect(await work.hold("pull", FIXED)).not.toBeNull();
  }
}, 60_000);
