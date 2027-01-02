import { afterEach, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { WorkItemState } from "../src/core";
import { FLOW_QUEUE, PG_MIGRATIONS_FOLDER, recordConfirmedRemoteMergeSteps } from "../src/db";
import { issueWorld, workOn, type IssueWorld } from "./issue-flow-world";

const worlds: IssueWorld[] = [];
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.end();
});

const KEY = "A-1";
const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const MERGED = "c".repeat(40);
type Work = Awaited<ReturnType<typeof workOn>>;
type Way = Readonly<{
  state: WorkItemState;
  before: (work: Work) => Promise<unknown>;
  /* Invariant: The four steps right after the update, by their first letter. */
  steps: string;
  after: (work: Work) => Promise<unknown>;
}>;

const checked = async (work: Work) => {
  await work.commit(HEAD);
  await work.event("turn_ended");
};
const built = async (work: Work) => {
  await work.begin();
  await checked(work);
};
const passes = (work: Work) => work.pass(HEAD);
const ways: Record<string, Way> = {
  "waits for its agent": {
    ...{ state: "queued", steps: "rooo", before: async () => {} },
    after: async (work) => {
      await built(work);
      await passes(work);
    },
  },
  "is with its agent": {
    ...{ state: "running", steps: "rooo", before: (work) => work.begin() },
    after: async (work) => {
      await checked(work);
      await passes(work);
    },
  },
  "asks a person": {
    ...{ state: "awaiting_input", steps: "rooo" },
    before: async (work) => {
      await work.begin();
      await work.event("blocking_question");
    },
    after: async (work) => {
      await work.event("answer_received");
      await checked(work);
      await passes(work);
    },
  },
  "is paused": {
    ...{ state: "paused", steps: "rooo" },
    before: async (work) => {
      await work.begin();
      await work.event("pause");
    },
    after: async (work) => {
      await work.event("resume");
      await checked(work);
      await passes(work);
    },
  },
  "has failed": {
    ...{ state: "failed", steps: "rooo" },
    before: async (work) => {
      await work.begin();
      await work.event("run_failed");
    },
    after: async (work) => {
      await work.event("restart");
      await built(work);
      await passes(work);
    },
  },
  "is in Closeout": { state: "verifying", steps: "droo", before: built, after: passes },
  "is in the merge lane": {
    ...{ state: "merge_queue", steps: "ddro", after: async () => {} },
    before: async (work) => {
      await built(work);
      await passes(work);
    },
  },
  "was sent back from the merge lane": {
    ...{ state: "queued", steps: "rooo" },
    before: async (work) => {
      await work.begin();
      await work.commit(OLD);
      await work.event("turn_ended");
      await work.pass(OLD);
      await work.publish(OLD);
      await work.event("restart");
    },
    after: async (work) => {
      await built(work);
      await passes(work);
    },
  },
};

/* Why: What an older Paws left: work, and neither a run nor a job that looks at one. Then the SQL of the migration itself. */
async function update({ db, clock }: IssueWorld) {
  const name = readdirSync(PG_MIGRATIONS_FOLDER).find((file) =>
    file.endsWith("_runs_for_started_work.sql"),
  )!;
  const parts = readFileSync(join(PG_MIGRATIONS_FOLDER, name), "utf8").split(
    "--> statement-breakpoint",
  );
  await db.transaction(function* (q) {
    yield* q.exec(q.orm.delete(q.t.workflowRun));
    yield* q.exec(q.orm.delete(q.t.job).where(eq(q.t.job.queue, FLOW_QUEUE)));
    for (const part of parts) yield* q.exec(q.orm.execute(sql.raw(part)));
  });
  /* Why: The database has the real time, so the job of the new run waits until then. */
  clock.advance(Date.now() + 1 - clock.now());
}

test.each(Object.entries(ways))("work that %s reaches its merge on its new run", async (_, way) => {
  const world = await issueWorld(null);
  worlds.push(world);
  await world.hand(KEY);
  const work = await workOn(world, KEY);
  await way.before(work);
  expect((await world.itemOf(KEY)).state).toBe(way.state);
  await world.settle();
  await update(world);

  const four = async () => {
    const now = await work.states();
    return ["implement", "closeout", "pr", "merge"].map((step) => now[step]![0]).join("");
  };
  expect((await world.runOf(KEY)).content).toBe("started-before-runs");
  expect(await four()).toBe(way.steps);

  await way.after(work);
  await world.settle();
  const { steps } = await world.runOf(KEY);
  expect(steps.implement!.gives).toMatchObject({ commit: HEAD });
  expect(steps.closeout!.gives).toMatchObject({ commit: HEAD });
  expect(await work.hold("pull", HEAD)).toBeNull();
  await work.publish(HEAD);
  await world.settle();
  expect(await work.hold("merge", HEAD)).toBeNull();

  await world.db.transaction((q) =>
    recordConfirmedRemoteMergeSteps(q, {
      ...{ itemId: work.id, repositoryOwner: "acme", repositoryName: "widgets", pullNumber: 7 },
      ...{ pullUrl: "https://example.test/7", mergeSha: MERGED, confirmedAt: world.clock.now() },
    }),
  );
  world.mergedAt(MERGED);
  await work.event("merge_accepted");
  expect(await work.states()).toEqual({
    ...{ implement: "done", closeout: "done", pr: "done", merge: "done" },
  });
  expect(await world.runs()).toMatchObject([{ state: "done", closed: null }]);
});
