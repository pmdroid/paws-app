import { deliverGitHub } from "./github-delivery";
import { afterEach, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { eq } from "drizzle-orm";
import { FakeClock, JOB_KIND } from "../src/core";
import {
  accrueAwake,
  applyWorkItemEvent,
  beginImplementRun,
  bindWorkItemRepository,
  configureWorkItem,
  enterMergeQueue,
  getWorkItem,
  insertQueuedItem,
  listJobs,
  recordItemCandidate,
  saveCheckpoint,
  sessionActivitySteps,
  type Db,
} from "../src/db";
import { checkCloseout } from "./closeout-liveness";
import { askAboutSlowCi } from "../src/loop/merge-jobs";
import { findOpenQuestion } from "../src/questions";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";

const NOW = 1_000_000;
const opened: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of opened.splice(0)) await close();
});

/* Why: Work from the New work form or a source plugin has no Linear issue and no Linear session. */
async function work() {
  const { db, close } = await tempStore();
  opened.push(close);
  await insertQueuedItem(db, { id: "eng-1", now: NOW });
  await seed(db, (q) =>
    q.orm
      .update(q.t.workItem)
      .set({ linearIssueId: null, linearIdentifier: null, sessionKey: null, sessionId: "eng-1" })
      .where(eq(q.t.workItem.id, "eng-1")),
  );
  await beginImplementRun(db, "eng-1", NOW);
  return db;
}

const asked = async (db: Db) => (await findOpenQuestion(db, "eng-1"))?.kind;

test("slow CI asks a person", async () => {
  const db = await work();
  await enterMergeQueue(db, "eng-1", { phase: "merge_queue", baseSha: "b", wipCommit: "h" });
  expect(await askAboutSlowCi(db, "eng-1", { checks: "test", now: NOW })).toBe(true);
  expect(await asked(db)).toBe("time-limit");
});

test("a quiet Closeout asks in the standalone session", async () => {
  const db = await work();
  const clock = new FakeClock(Date.now());
  await applyWorkItemEvent(db, "eng-1", "turn_ended", { now: clock.now() });
  await saveCheckpoint(db, "eng-1", { phase: "verifying", baseSha: "b", wipCommit: "h" });
  const cancelled: string[] = [];
  const recover = () =>
    checkCloseout(db, {
      now: clock.now(),
      cancel: async (id) => {
        cancelled.push(id);
      },
      journal: () => {},
    });
  clock.advance(90 * 60_000);
  await recover();
  expect(cancelled).toEqual(["eng-1"]);
  const retries = (await listJobs(db)).filter((job) => job.queue === JOB_KIND.reverify);
  expect(retries).toHaveLength(0);
  expect(await findOpenQuestion(db, "eng-1")).toMatchObject({
    kind: "closeout-help",
    reason: "closeout_quiet",
  });
});
test("reaching the time limit asks a person instead of failing the work", async () => {
  const db = await work();
  await configureWorkItem(db, "eng-1", { maxAwakeMs: 60_000 });
  await accrueAwake(db, "eng-1", 0, NOW, undefined, true);
  const reached = await accrueAwake(db, "eng-1", 61_000, NOW + 61_000, undefined, true);
  expect(reached).toMatchObject({ capped: false, asked: true });
  expect((await getWorkItem(db, "eng-1"))?.state).toBe("running");
  expect((await listJobs(db)).map((job) => job.queue)).toContain("item.ask");
});

test("the agent hears of someone else's push once", async () => {
  const db = await work();
  await bindWorkItemRepository(db, "eng-1", {
    owner: "acme",
    repo: "one",
    remoteUrl: "https://github.com/acme/one.git",
  });
  await recordItemCandidate(db, {
    itemId: "eng-1",
    sha: "paws-head",
    branch: "paws/eng-1",
    recordedAt: NOW,
  });
  const told: string[] = [];
  for (const deliveryId of ["d-1", "d-2"])
    await deliverGitHub(
      db,
      {
        deliveryId,
        event: "pull_request",
        payload: JSON.stringify({
          action: "synchronize",
          sender: { login: "octo", type: "User" },
          repository: { id: 1, name: "one", full_name: "acme/one", owner: { login: "acme" } },
          pull_request: { head: { ref: "paws/eng-1", sha: "their-head", repo: { id: 1 } } },
        }),
      },
      NOW,
      {
        appId: async () => "1",
        appLogin: () => "paws-app[bot]",
        ignoredComments: () => ({ bots: [], markers: [] }),
      },
      (itemId) => {
        told.push(itemId);
        return true;
      },
    );
  expect(told).toEqual(["eng-1"]);
  const timeline = await db.run((q) =>
    sessionActivitySteps(q, { itemId: "eng-1", sessionIds: ["eng-1"] }),
  );
  expect(timeline.map((entry) => entry.body)).toEqual([
    "octo pushed to paws/eng-1; Paws keeps these commits.",
  ]);
});

test("the merge and review questions use the session a question can be asked in", async () => {
  const source = await readFile("src/loop/orchestrator.ts", "utf8");
  expect(source.match(/^\s+session: \([^)]*\) => this\.activitySession\(/gm)).toBeNull();
});
