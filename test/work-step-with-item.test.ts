import { afterEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  applyWorkItemEvent,
  applyWorkItemEventSteps,
  enqueueJobSteps,
  getWorkItem,
  listJobs,
  listWorkItemEventRows,
  newestFlowSteps,
  pgSchema,
  type Db,
} from "../src/db";
import type { WorkflowStepState, WorkItemEvent, WorkItemState } from "../src/core";
import type { Definition } from "../src/workflows/definition";
import { flowFile, issueWorld, labelled, workOn, type IssueWorld } from "./issue-flow-world";
import { disagreements } from "./work-agrees";
import { allowWrites, failWrites, injectedWriteFailure } from "./workflow-world";

const worlds: IssueWorld[] = [];
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.end();
});

const FIRST = "a".repeat(40);
const NEWER = "b".repeat(40);

async function open(connections = 1) {
  const files = { "default.yaml": flowFile("default"), "ask.yaml": flowFile("ask-after") };
  const world = await issueWorld(files, { connections });
  worlds.push(world);
  return world;
}
/* Invariant: No job has run since the event, so only its own transaction can have moved a step. */
async function started(world: IssueWorld, key: string, label?: string) {
  await world.hand(key, label ? labelled(key, label) : {});
  await world.settle();
  const work = await workOn(world, key);
  await work.begin();
  const run = () => world.db.run((q) => newestFlowSteps<Definition>(q, work.id));
  return {
    ...work,
    four: async (): Promise<WorkflowStepState[]> => {
      const { steps } = (await run())!;
      return ["implement", "closeout", "pr", "merge"].map((name) => steps[name]!.state);
    },
    state: async () => (await getWorkItem(world.db, work.id))!.state,
  };
}

const IMPLEMENT = ["running", "open", "open", "open"] as const;
const CLOSEOUT = ["done", "running", "open", "open"] as const;
const LANE = ["done", "done", "open", "open"] as const;

describe("an event moves the work and its step together", () => {
  const walks: Record<string, [WorkItemEvent, WorkItemState, readonly WorkflowStepState[]][]> = {
    "through a pause": [
      ["turn_ended", "verifying", CLOSEOUT],
      ["pause", "paused", CLOSEOUT],
      ["resume", "running", IMPLEMENT],
    ],
    "through a failure and a new start": [
      ["turn_ended", "verifying", CLOSEOUT],
      ["closeout_infra_failed", "failed", ["done", "failed", "open", "open"]],
      ["restart", "queued", IMPLEMENT],
    ],
    "to the merge lane and back": [
      ["turn_ended", "verifying", CLOSEOUT],
      ["closeout_accepted", "merge_queue", LANE],
      ["reverify_requested", "verifying", CLOSEOUT],
      ["closeout_accepted", "merge_queue", LANE],
      ["merge_accepted", "merged", ["done", "done", "done", "done"]],
    ],
  };
  for (const [name, walk] of Object.entries(walks))
    test(name, async () => {
      const world = await open();
      const work = await started(world, "A-1");
      expect([await work.state(), await work.four()]).toEqual(["running", [...IMPLEMENT]]);
      for (const [event, state, steps] of walk) {
        await work.event(event);
        expect([event, await work.state(), await work.four()]).toEqual([event, state, [...steps]]);
        expect(await disagreements(world.db)).toEqual([]);
      }
    });

  test("and the event row keeps where it came from and where it went", async () => {
    const world = await open();
    const work = await started(world, "A-1");
    for (const event of ["turn_ended", "closeout_accepted", "cancel"] as const)
      await work.event(event);
    const { workItemEvent } = pgSchema;
    const rows = await world.db.run((q) =>
      q.all(
        q.orm
          .select()
          .from(workItemEvent)
          .where(eq(workItemEvent.itemId, work.id))
          .orderBy(workItemEvent.id),
      ),
    );
    expect(rows.slice(-3).map(({ event, fromStep, toStep }) => [event, fromStep, toStep])).toEqual([
      ["turn_ended", "implement", "closeout"],
      ["closeout_accepted", "closeout", "pull_request"],
      ["cancel", "pull_request", "pull_request"],
    ]);
  });
});

describe("a save that breaks off", () => {
  for (const point of [
    "AFTER INSERT ON work_item_event",
    "AFTER UPDATE ON workflow_step",
    "AFTER INSERT ON job",
  ])
    test(`${point}: the work and its step stay where they were`, async () => {
      const world = await open();
      const work = await started(world, "A-1");
      await world.settle();
      const ends = () =>
        world.db.transaction(function* (q) {
          const now = world.clock.now();
          yield* applyWorkItemEventSteps(q, work.id, "turn_ended", { now });
          yield* enqueueJobSteps(q, { queue: "test", jobKey: "test", payload: {}, now });
        });
      await failWrites(world.db, point);
      expect(injectedWriteFailure(await ends().catch((error: unknown) => error))).toBe(true);
      expect([await work.state(), await work.four()]).toEqual(["running", [...IMPLEMENT]]);
      await allowWrites(world.db);
      await ends();
      expect([await work.state(), await work.four()]).toEqual(["verifying", [...CLOSEOUT]]);
    });
});

/* Why: A control plane that comes too late with its event is refused, and nothing else may go wrong. */
const tries = (db: Db, id: string, event: WorkItemEvent, now: number) =>
  applyWorkItemEvent(db, id, event, { now }).then(
    () => 1,
    (error: Error) => {
      if (/TransitionRejected/.test(error.name)) return 0;
      throw error;
    },
  );

test("two control planes that move one piece of work while its run is saved lose no move", async () => {
  const world = await open(8);
  const planes = [await world.plane("two"), await world.plane("three")];
  for (let round = 0; round < (process.env.PAWS_TEST_DATABASE_URL ? 10 : 2); round++) {
    const work = await started(world, `R-${round}`);
    const run = await world.runOf(`R-${round}`);
    const walk: WorkItemEvent[] = ["turn_ended", "closeout_accepted", "pause"];
    for (const event of walk) {
      const before = (await listWorkItemEventRows(world.db, work.id)).length;
      const [one, two] = await Promise.all([
        tries(world.db, work.id, event, world.clock.now()),
        tries(world.db, work.id, event, world.clock.now()),
        ...planes.map(({ workflows }) => workflows.follow(run.id)),
      ]);
      expect([event, one + two]).toEqual([event, 1]);
      expect((await listWorkItemEventRows(world.db, work.id)).length).toBe(before + 1);
      expect(await disagreements(world.db)).toEqual([]);
    }
  }
}, 60_000);

test("a yes for an older commit holds the newer one back before any job has looked at it", async () => {
  const world = await open();
  const work = await started(world, "A-1", "ask after");
  await work.commit(FIRST);
  await work.event("turn_ended");
  await work.pass(FIRST);
  expect(await work.states()).toMatchObject({ ok: "asking" });
  await world.answer("A-1", "ok", "go");
  expect(await work.hold("pull", FIRST)).toBeNull();
  await work.event("reverify_requested");
  await work.pass(NEWER);
  const pending = (await listJobs(world.db)).filter(({ status }) => status === "pending");
  expect(pending.length).toBeGreaterThan(0);
  expect(await work.hold("pull", NEWER)).not.toBeNull();
  expect(await work.hold("merge", NEWER)).not.toBeNull();
  expect(await work.states()).toMatchObject({ ok: "asking", pr: "open" });
});
