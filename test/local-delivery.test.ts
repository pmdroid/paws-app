import { afterEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { JOB_KIND, type Delivery, type WorkItemState } from "../src/core";
import {
  applyDecisionSteps,
  applyWorkCommand,
  bindWorkItemRepository,
  driveItemSteps,
  markRun,
  endedCheckpointRefItemsSteps,
  getWorkItem,
  insertQueuedItem,
  insertRun,
  listJobs,
  markCloseoutAccepted,
  queueMergeSteps,
  recordItemPullRequest,
  recoverOnStartup,
  saveCheckpoint,
  saveItemDependenciesSteps,
  setCurrentRun,
  type Db,
} from "../src/db";
import { itemReadiness } from "../src/intake";
import { acceptCloseout } from "../src/loop";
import { mergeAcceptedWork } from "../src/loop/accepted-work";
import { sweepHandMerges } from "../src/loop/hand-merges";
import { enqueueVerifiedMerge } from "../src/loop/merge-jobs";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const FOLDER = "local:0123456789ABCDEFGHJKMNPQRS";
const REPOSITORY: Record<Delivery, { owner: string; repo: string; remoteUrl: string }> = {
  merge: { owner: "acme", repo: "app", remoteUrl: "https://github.com/acme/app.git" },
  local_branch: { owner: FOLDER, repo: "", remoteUrl: "" },
};

const openStores: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of openStores.splice(0)) await close();
});

async function openStore(): Promise<Db> {
  const { db, close } = await tempStore();
  openStores.push(close);
  return db;
}

async function itemIn(db: Db, state: WorkItemState, delivery: Delivery, id = "item") {
  await insertQueuedItem(db, { id, branchName: `paws/${id}`, now: 1 });
  await bindWorkItemRepository(db, id, REPOSITORY[delivery]);
  const run = await insertRun(db, { itemId: id, kind: "implement", status: "active", now: 1 });
  await setCurrentRun(db, id, run.id);
  await seed(db, (q) => q.orm.update(q.t.workItem).set({ state }).where(eq(q.t.workItem.id, id)));
  await saveCheckpoint(db, id, { phase: "verifying", baseSha: BASE, wipCommit: HEAD });
  return (await getWorkItem(db, id))!;
}

const jobsOf = async (db: Db, queue: string) =>
  (await listJobs(db)).filter((job) => job.queue === queue);

type MergePath = {
  from: WorkItemState;
  localEnds: WorkItemState;
  run: (db: Db) => Promise<unknown>;
};

const PATHS: Record<string, MergePath> = {
  "src/loop/merge-jobs.ts: the final checks pass": {
    from: "verifying",
    localEnds: "completed",
    run: async (db) => {
      const { version, currentRunId } = (await getWorkItem(db, "item"))!;
      const expected = { version, runId: currentRunId };
      const input = { itemId: "item", base: BASE, head: HEAD, summary: "Accepted.", now: 10 };
      return acceptCloseout(db, { ...input, expected });
    },
  },
  "src/loop/merge-jobs.ts: a verified head is queued again": {
    from: "verifying",
    localEnds: "verifying",
    run: (db) =>
      enqueueVerifiedMerge(db, { itemId: "item", head: HEAD, summary: "Accepted.", now: 10 }).catch(
        (error: unknown) => expect(String(error)).toContain("local folder"),
      ),
  },
  "src/loop/accepted-work.ts: a resume, a restart or an answer finds accepted work": {
    from: "awaiting_input",
    localEnds: "awaiting_input",
    run: async (db) => {
      await markCloseoutAccepted(db, "item", HEAD);
      return mergeAcceptedWork(db, "item", { now: 10 });
    },
  },
  "src/loop/hand-merges.ts: the pull request was merged by hand": {
    from: "awaiting_input",
    localEnds: "awaiting_input",
    run: async (db) => {
      await recordItemPullRequest(db, {
        itemId: "item",
        pullNumber: 7,
        pullUrl: "https://github.com/acme/app/pull/7",
        openedAt: 2,
      });
      return sweepHandMerges({
        store: db,
        read: async () => ({
          repositoryOwner: "acme",
          repositoryName: "app",
          pullNumber: 7,
          pullUrl: "https://github.com/acme/app/pull/7",
          mergeSha: "c".repeat(40),
        }),
        now: () => 10,
        state: { after: null, journaled: new Map() },
        journal: () => {},
      });
    },
  },
  "src/db/recovery.ts: liveness picks up accepted work after its merge job is lost": {
    from: "merge_queue",
    localEnds: "verifying",
    run: async (db) => {
      const item = (await getWorkItem(db, "item"))!;
      await markRun(db, item.currentRunId!, "ended", 6);
      await markCloseoutAccepted(db, "item", HEAD, 7);
      await saveCheckpoint(db, "item", { phase: "merge_queue", baseSha: BASE, wipCommit: HEAD });
      return db.transaction((q) => driveItemSteps(q, "item", 10 * 60_000));
    },
  },
  "src/db/decisions.ts: a restart finds the item in the merge queue": {
    from: "merge_queue",
    localEnds: "verifying",
    run: async (db) => {
      const item = (await getWorkItem(db, "item"))!;
      return db.transaction((q) =>
        applyDecisionSteps(q, item, { type: "keep_place", mergeCallInFlight: false }, 10),
      );
    },
  },
};

describe.each(Object.entries(PATHS))("%s", (_name, path) => {
  test("queues a merge for an item with a pull request", async () => {
    const db = await openStore();
    await itemIn(db, path.from, "merge");
    await path.run(db);
    expect(await jobsOf(db, JOB_KIND.merge)).toHaveLength(1);
  });

  test("queues none for an item on a local folder", async () => {
    const db = await openStore();
    await itemIn(db, path.from, "local_branch");
    await path.run(db);
    expect(await jobsOf(db, JOB_KIND.merge)).toEqual([]);
    expect((await getWorkItem(db, "item"))?.state).toBe(path.localEnds);
  });

  test("queues none for a local item when Paws restarts before and after it", async () => {
    const db = await openStore();
    await itemIn(db, path.from, "local_branch");
    await recoverOnStartup(db, 5);
    expect(await jobsOf(db, JOB_KIND.merge)).toEqual([]);
    await path.run(db);
    await recoverOnStartup(db, 20);
    expect(await jobsOf(db, JOB_KIND.merge)).toEqual([]);
  });
});

test("the table names every file that can queue a merge, and only one step writes the job", () => {
  const src = new URL("../src/", import.meta.url).pathname;
  const files = readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
    .map((file) => ({ file: `src/${file}`, text: readFileSync(join(src, file), "utf8") }));
  const named = (pattern: RegExp) =>
    files.filter(({ text }) => pattern.test(text)).map(({ file }) => file);
  expect(named(/(?<!function\* )queueMergeSteps\(/).sort()).toEqual(
    [...new Set(Object.keys(PATHS).map((name) => name.split(":")[0]!))].sort(),
  );
  expect(named(/queue:\s*(?:JOB_KIND\.merge\b(?!\.)|"github\.merge")/).sort()).toEqual([
    "src/core/kinds.ts",
    "src/db/queue-merge.ts",
  ]);
});

test("a local item that passes the final checks completes, and nothing on GitHub follows", async () => {
  const db = await openStore();
  await itemIn(db, "verifying", "local_branch");
  await PATHS["src/loop/merge-jobs.ts: the final checks pass"]!.run(db);
  expect(await getWorkItem(db, "item")).toMatchObject({
    state: "completed",
    acceptedHead: HEAD,
    deliveredHead: null,
  });
  expect(await listJobs(db)).toEqual([]);
  expect(await db.run((q) => endedCheckpointRefItemsSteps(q))).toEqual([]);
});

test.each(["merge", "local_branch"] as const)(
  "cancelling a %s item closes a pull request only when there can be one",
  async (delivery) => {
    const db = await openStore();
    await itemIn(db, "running", delivery);
    const cancel = { type: "cancel", itemId: "item", source: "dashboard", requestedAt: 5 } as const;
    await applyWorkCommand(db, cancel, 5, undefined, {
      closePullRequest: { comment: "Stopped." },
    });
    expect((await getWorkItem(db, "item"))?.state).toBe("cancelled");
    const github = delivery === "merge" ? 1 : 0;
    expect(await jobsOf(db, JOB_KIND.closeStoppedPull)).toHaveLength(github);
    expect(await db.run((q) => endedCheckpointRefItemsSteps(q))).toHaveLength(github);
  },
);

test("an item waits for local work until its owner accepted it, not until it finished", async () => {
  const db = await openStore();
  await itemIn(db, "verifying", "local_branch", "item");
  await seed(db, (q) =>
    q.orm.insert(q.t.workItem).values({
      ...{ id: "next", delegationId: "next", title: "next", state: "queued" },
      ...{ position: 0, branchName: "paws/next", createdAt: 1 },
    }),
  );
  await db.transaction((q) =>
    saveItemDependenciesSteps(q, "next", [{ kind: "item", ref: "item" }]),
  );
  await PATHS["src/loop/merge-jobs.ts: the final checks pass"]!.run(db);
  expect((await getWorkItem(db, "item"))?.state).toBe("completed");
  expect(await itemReadiness(db, "next", "start")).toBe("blocked");
  await seed(db, (q) =>
    q.orm.update(q.t.workItem).set({ deliveredHead: HEAD }).where(eq(q.t.workItem.id, "item")),
  );
  expect(await itemReadiness(db, "next", "start")).toBeNull();
});

describe("binding a repository", () => {
  test.each(["merge", "local_branch"] as const)("saves how the code leaves: %s", async (kind) => {
    const db = await openStore();
    await insertQueuedItem(db, { id: "item", now: 1 });
    expect((await getWorkItem(db, "item"))?.delivery).toBe("merge");
    for (let again = 0; again < 2; again++)
      expect(await bindWorkItemRepository(db, "item", REPOSITORY[kind])).toEqual(REPOSITORY[kind]);
    expect((await getWorkItem(db, "item"))?.delivery).toBe(kind);
  });

  test.each([
    { owner: "local:short" },
    { owner: `${FOLDER}/../etc` },
    { repo: "app" },
    { remoteUrl: "/home/someone/project" },
  ])("refuses a local folder named with %o", async (wrong) => {
    const db = await openStore();
    await insertQueuedItem(db, { id: "item", now: 1 });
    await expect(
      bindWorkItemRepository(db, "item", { ...REPOSITORY.local_branch, ...wrong }),
    ).rejects.toThrow("requires an owner");
    expect((await getWorkItem(db, "item"))?.delivery).toBe("merge");
  });

  test("an item keeps the repository it has, and so its delivery", async () => {
    const db = await openStore();
    await insertQueuedItem(db, { id: "item", now: 1 });
    await bindWorkItemRepository(db, "item", REPOSITORY.merge);
    await expect(bindWorkItemRepository(db, "item", REPOSITORY.local_branch)).rejects.toThrow(
      "cannot change",
    );
    expect((await getWorkItem(db, "item"))?.delivery).toBe("merge");
  });
});

test("the shared step refuses even when a caller forgot to ask", async () => {
  const db = await openStore();
  await itemIn(db, "merge_queue", "local_branch");
  const job = { itemId: "item", jobKey: "merge:item", payload: {}, now: 10 };
  expect(await db.transaction((q) => queueMergeSteps(q, job))).toBeNull();
  expect(await db.transaction((q) => queueMergeSteps(q, { ...job, rearm: true }))).toBeNull();
  expect(await listJobs(db)).toEqual([]);
});
