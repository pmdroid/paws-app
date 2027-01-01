import { pickUpWork } from "./pickup";
import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  applyWorkItemEvent,
  bindWorkItemRepository,
  claimNextJob,
  consumeWorkspaceBootstrap,
  enqueueJob,
  getQueuePosition,
  getWorkItem,
  insertQueuedItem,
  insertRun,
  listQueuePositions,
  listWaitsSteps,
  putWorkspaceUser,
  type Db,
} from "../src/db";
import { asc, sql, type SQL } from "drizzle-orm";
import { issueWorkspaceBootstrap, workspaceId, workspaceTokenHash } from "../src/workspace";
import { currentPhasesForItemsSteps } from "../src/item-phase";
import { JOB_KIND } from "../src/core";
import { confirmFakeMergePg, workspaceDispatchPg as workspaceDispatch } from "./fake-workspace";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { saveSchedulingContext } from "./scheduling-context";
import { postedTexts, startTestWork, testIssue } from "./start-work";

const exec = (db: Db, query: SQL) => db.run((q) => q.exec(q.orm.execute(query)));

const admissions = (db: Db) =>
  db.run((q) =>
    q.all(
      q.orm
        .select({
          projectKey: q.t.schedulerAdmission.projectKey,
          paths: q.t.schedulerAdmission.paths,
          hot: q.t.schedulerAdmission.hot,
        })
        .from(q.t.schedulerAdmission)
        .orderBy(asc(q.t.schedulerAdmission.itemId)),
    ),
  );

const repository = { owner: "owner", repo: "repo", remoteUrl: "https://example.invalid/repo.git" };

function brief(description: string): string {
  return JSON.stringify({
    issue: {
      source: "linear",
      issueId: "issue",
      identifier: "SCH-1",
      title: "Work",
      description,
      acceptanceCriteria: null,
    },
    epic: null,
  });
}

test("while no code host runs, only work without a GitHub repository is admitted", async () => {
  const { db, close } = await tempStore();
  try {
    const folder = { owner: "local:01J00000000000000000000000", repo: "", remoteUrl: "" };
    for (const [index, id] of ["github", "folder", "question"].entries())
      await insertQueuedItem(db, { id, now: index });
    await bindWorkItemRepository(db, "github", repository);
    await bindWorkItemRepository(db, "folder", folder);
    const missing = { now: 1000, codeHostMissing: true };
    assert.deepEqual(await workspaceDispatch(db, missing), ["folder", "question"]);
    assert.equal((await getWorkItem(db, "github"))?.state, "queued");
    const waits = () => db.run((q) => listWaitsSteps(q, ["github"]));
    assert.equal((await waits())[0]?.reason, "code_host_missing");
    // Invariant: It starts by itself once a code host runs.
    assert.deepEqual(await workspaceDispatch(db, { now: 2000 }), ["github"]);
    assert.deepEqual(await waits(), []);
  } finally {
    await close();
  }
});

test.each([
  [
    "a code host that has not answered",
    "no-answer",
    "owner/repo's Closeout policy read is waiting for Example Host (Example Host has not answered for 30 min (HTTP 500)).",
  ],
  [
    "a folder that can't be read",
    "folder",
    "owner/repo's Closeout policy can't be read (Paws could not read its copy of the folder for 30 min (HTTP 500)); Paws starts it once it can read the folder",
  ],
  [
    "a broken file",
    "unreadable",
    "owner/repo has no usable Closeout policy on main (HTTP 500); Paws starts it once main has one",
  ],
  [
    "an outage saved without a reason",
    undefined,
    "owner/repo has no usable Closeout policy on main (HTTP 500); Paws starts it once main has one",
  ],
] as const)("%s holds queued work and says why", async (_, reason, why) => {
  const { db, close } = await tempStore();
  try {
    await insertQueuedItem(db, { id: "held", now: 0 });
    await bindWorkItemRepository(db, "held", repository);
    await seed(db, (q) =>
      q.orm.insert(q.t.closeoutPolicyOutage).values({
        ...{ repository: "owner/repo", startedAt: 0, error: "HTTP 500", reason },
        ...{ policyPath: ".agents/closeout.yaml", mainSha: "" },
      }),
    );
    const lines: string[] = [];
    const options = {
      now: 1000,
      codeHostLabel: "Example Host",
      log: (line: string) => lines.push(line),
    };
    assert.deepEqual(await workspaceDispatch(db, options), []);
    assert.deepEqual(lines, [`item held held: ${why}`]);
    const [wait] = await db.run((q) => listWaitsSteps(q, ["held"]));
    assert.equal(wait?.reason, "policy_outage");
    assert.equal(wait?.deadlineAt, 86_400_000);
    const phases = await db.run((q) =>
      currentPhasesForItemsSteps(q, ["held"], 1000, {
        kind: "dashboard",
        workspaceId: null,
        runnerNames: "all",
        issues: "all",
        accessDetail: true,
      }),
    );
    assert.equal(phases.get("held")?.currentPhase.text, why);
    assert.equal((await getWorkItem(db, "held"))?.state, "queued");
  } finally {
    await close();
  }
});

test("three ready items in one project and repository are all admitted", async () => {
  const { db, close } = await tempStore();
  try {
    const ids = ["a", "b", "c"];
    for (const [index, id] of ids.entries()) {
      await insertQueuedItem(db, { id, now: index });
      await bindWorkItemRepository(db, id, repository);
      await saveSchedulingContext(db, {
        itemId: id,
        projectId: "project",
        paths: ["src/same.ts"],
      });
    }
    assert.deepEqual(await workspaceDispatch(db, { now: 1000 }), ids);
    assert.deepEqual(
      await admissions(db),
      ids.map(() => ({ projectKey: "*", paths: [], hot: 0 })),
    );
  } finally {
    await close();
  }
});

test("two ready items with overlapping path hints are both admitted", async () => {
  const { db, close } = await tempStore();
  try {
    for (const [index, id] of ["left", "right"].entries()) {
      await insertQueuedItem(db, { id, now: index });
      await bindWorkItemRepository(db, id, repository);
      const value = brief(index === 0 ? "paths: src/shared/**" : "paths: src/shared/file.ts");
      await exec(db, sql`UPDATE work_item SET brief=${value} WHERE id=${id}`);
    }
    assert.deepEqual(await workspaceDispatch(db, { now: 1000 }), ["left", "right"]);
    assert.deepEqual(
      (await admissions(db)).map(({ paths, hot }) => ({ paths, hot })),
      [
        { paths: [], hot: 0 },
        { paths: [], hot: 0 },
      ],
    );
  } finally {
    await close();
  }
});

test("work blocked by an issue is admitted only after that issue's work is merged", async () => {
  const { db, close } = await tempStore();
  try {
    const blocker = await startTestWork(db, testIssue("DEP-2", { id: "a" }));
    const blocked = await startTestWork(db, testIssue("DEP-3", { id: "b", blockedBy: ["a"] }));
    for (const { id } of [blocker, blocked]) await bindWorkItemRepository(db, id, repository);
    assert.deepEqual(await workspaceDispatch(db, { now: 1000 }), [blocker.id]);
    await exec(db, sql`UPDATE work_item SET state='merged' WHERE id=${blocker.id}`);
    assert.deepEqual(await workspaceDispatch(db, { now: 1001 }), []);
    await confirmFakeMergePg(db, blocker.id);
    assert.deepEqual(await workspaceDispatch(db, { now: 1002 }), [blocked.id]);
  } finally {
    await close();
  }
});

test("a longer blocker chain is admitted before an unrelated ready item", async () => {
  const { db, close } = await tempStore();
  try {
    for (const [index, id] of ["d", "c", "b", "a"].entries()) {
      await insertQueuedItem(db, { id, now: index });
      await bindWorkItemRepository(db, id, repository);
    }
    await exec(
      db,
      sql`INSERT INTO work_dependency(blocker_kind, blocker_ref, blocked_kind, blocked_ref) VALUES('item', 'a', 'item', 'b')`,
    );
    await exec(
      db,
      sql`INSERT INTO work_dependency(blocker_kind, blocker_ref, blocked_kind, blocked_ref) VALUES('item', 'b', 'item', 'c')`,
    );
    const admitted = await workspaceDispatch(db, {
      now: 1000,
    });
    assert.deepEqual(admitted, ["a", "d"]);
    assert.ok(admitted.indexOf("a") < admitted.indexOf("d"));
  } finally {
    await close();
  }
});

test("blocker depth stays on the active item when a merged row shares its issue", async () => {
  const { db, close } = await tempStore();
  try {
    for (const [index, id] of ["old", "d", "b", "a"].entries()) {
      await insertQueuedItem(db, { id, now: index });
      await bindWorkItemRepository(db, id, repository);
    }
    await exec(
      db,
      sql`UPDATE work_item SET issue_provider='tracker', issue_instance='tracker', issue_external_id='issue-a', issue_key='DEP-1', state=CASE id WHEN 'old' THEN 'merged' ELSE state END WHERE id IN ('old', 'a')`,
    );
    await exec(
      db,
      sql`INSERT INTO work_dependency(blocker_kind, blocker_ref, blocked_kind, blocked_ref) VALUES('tracker', 'issue-a', 'item', 'b')`,
    );
    assert.deepEqual(await workspaceDispatch(db, { now: 1000 }), ["a", "d"]);
  } finally {
    await close();
  }
});

async function runners(db: Db, ids: string[]): Promise<void> {
  const userId = await putWorkspaceUser(db, {
    id: workspaceId(),
    linearUserId: "owner",
    name: "Owner",
    email: "owner@example.invalid",
  });
  const workspace = await consumeWorkspaceBootstrap(db, {
    id: workspaceId(),
    organizationId: "org",
    name: "Fixture",
    userId,
    tokenHash: workspaceTokenHash(await issueWorkspaceBootstrap(db, "org", 0)),
    now: 0,
  });
  for (const id of ids)
    await exec(
      db,
      sql`INSERT INTO runner(id,workspace_id,owner_user_id,name,status,created_at,last_seen_at) VALUES(${id},${workspace.id},${userId},${id},'active',0,1000)`,
    );
}

async function placeOnRunner(db: Db, itemId: string, runnerId: string): Promise<void> {
  const run = await insertRun(db, { itemId, now: 0, status: "active" });
  await exec(
    db,
    sql`INSERT INTO runner_work(run_id,runner_id,workspace_id,generation,runner_fence,command_id,lease_until)
    SELECT ${run.id},id,workspace_id,1,0,${`cmd-${itemId}`},${60_000} FROM runner WHERE id=${runnerId}`,
  );
}

async function leaveRunner(db: Db, itemId: string): Promise<void> {
  await exec(
    db,
    sql`UPDATE runner_work SET ended_at=0,teardown_confirmed_at=0 WHERE run_id IN (SELECT id FROM run WHERE item_id=${itemId})`,
  );
  await exec(db, sql`UPDATE run SET status='ended' WHERE item_id=${itemId}`);
}

test("a waiting item's place in line moves up as items ahead start or leave", async () => {
  const { db, close } = await tempStore();
  try {
    await runners(db, ["runner-1", "runner-2"]);
    for (const [id, runnerId] of [
      ["busy-1", "runner-1"],
      ["busy-2", "runner-2"],
    ] as const) {
      await insertQueuedItem(db, { id, now: 0 });
      await applyWorkItemEvent(db, id, "dispatched");
      await placeOnRunner(db, id, runnerId);
    }
    const ready = ["a", "b", "c", "d"];
    for (const [index, id] of ready.entries()) await insertQueuedItem(db, { id, now: index + 1 });
    const line = async () =>
      (await listQueuePositions(db)).map(({ itemId, position, busySlots, totalSlots }) => [
        itemId,
        position,
        `${busySlots}/${totalSlots}`,
      ]);

    assert.deepEqual(await workspaceDispatch(db, { now: 1000 }), []);
    assert.deepEqual(await line(), [
      ["a", 1, "2/2"],
      ["b", 2, "2/2"],
      ["c", 3, "2/2"],
      ["d", 4, "2/2"],
    ]);
    assert.deepEqual(await getQueuePosition(db, "c"), {
      itemId: "c",
      position: 3,
      busySlots: 2,
      totalSlots: 2,
      ownerCap: null,
      waitingFor: null,
    });

    await applyWorkItemEvent(db, "busy-1", "blocking_question");
    await leaveRunner(db, "busy-1");
    assert.deepEqual(await workspaceDispatch(db, { now: 1001 }), ["a"]);
    assert.deepEqual(await line(), [
      ["b", 1, "2/2"],
      ["c", 2, "2/2"],
      ["d", 3, "2/2"],
    ]);

    await exec(db, sql`UPDATE work_item SET cancel_requested=1 WHERE id='b'`);
    await workspaceDispatch(db, { now: 1002 });
    assert.deepEqual(await line(), [
      ["c", 1, "2/2"],
      ["d", 2, "2/2"],
    ]);
    assert.equal(await getQueuePosition(db, "b"), null);

    await exec(db, sql`UPDATE runner SET last_seen_at=0`);
    await workspaceDispatch(db, { now: 120_000 });
    assert.deepEqual(await line(), []);
  } finally {
    await close();
  }
});

test("queued items wait for a free runner slot, and work in flight keeps its slot", async () => {
  const { db, close } = await tempStore();
  try {
    await runners(db, ["runner-1", "runner-2"]);
    await insertQueuedItem(db, { id: "busy", now: 0 });
    await applyWorkItemEvent(db, "busy", "dispatched");
    await placeOnRunner(db, "busy", "runner-1");
    for (const [index, id] of ["a", "b", "c"].entries())
      await insertQueuedItem(db, { id, now: index + 1 });
    assert.deepEqual(await workspaceDispatch(db, { now: 1000 }), ["a"]);
    assert.deepEqual(await workspaceDispatch(db, { now: 1001 }), []);
    await applyWorkItemEvent(db, "busy", "blocking_question");
    await leaveRunner(db, "busy");
    assert.deepEqual(await workspaceDispatch(db, { now: 1002 }), ["b"]);
  } finally {
    await close();
  }
});

test("work back in flight without an admission is re-admitted, so its jobs run in parallel", async () => {
  const { db, close } = await tempStore();
  try {
    for (const id of ["a", "b"]) {
      await insertQueuedItem(db, { id, now: 0 });
      await bindWorkItemRepository(db, id, repository);
      await applyWorkItemEvent(db, id, "dispatched");
      await applyWorkItemEvent(db, id, "turn_ended");
      await enqueueJob(db, { queue: JOB_KIND.reverify, payload: { itemId: id }, now: 0 });
    }
    await workspaceDispatch(db, { now: 1000 });
    const claimed = [await claimNextJob(db, { now: 1000 }), await claimNextJob(db, { now: 1000 })];
    assert.deepEqual(
      claimed.map((job) => (job?.payload as { itemId?: string } | undefined)?.itemId ?? null),
      ["a", "b"],
    );
  } finally {
    await close();
  }
});

test("work stuck in flight with no job is queued again and doesn't block other starts", async () => {
  const { db, close } = await tempStore();
  try {
    const { id: stuck } = await startTestWork(db, testIssue("SCH-1"));
    await bindWorkItemRepository(db, stuck, repository);
    await applyWorkItemEvent(db, stuck, "dispatched");
    await applyWorkItemEvent(db, stuck, "turn_ended");
    const finished = await enqueueJob(db, {
      queue: JOB_KIND.reverify,
      payload: { itemId: stuck },
      now: 0,
    });
    await exec(db, sql`UPDATE job SET status='done', finished_at=0 WHERE id=${finished}`);
    await insertQueuedItem(db, { id: "next", now: 1 });
    await bindWorkItemRepository(db, "next", repository);
    const now = 10 * 60_000;
    await pickUpWork(db, now);
    const tick = await claimNextJob(db, { now, queues: [JOB_KIND.schedulerTick] });
    assert.equal(tick?.queue, JOB_KIND.schedulerTick);
    assert.deepEqual(await workspaceDispatch(db, { now }), ["next"]);
    const claimed = [await claimNextJob(db, { now }), await claimNextJob(db, { now })].map(
      (job) => `${job?.queue}:${(job?.payload as { itemId?: string } | undefined)?.itemId}`,
    );
    assert.deepEqual(claimed.sort(), [`${JOB_KIND.start}:next`, `${JOB_KIND.reverify}:${stuck}`]);
    assert.equal((await postedTexts(db)).filter((text) => text.itemId === stuck).length, 1);
  } finally {
    await close();
  }
});

async function mergeQueueItem(db: Db): Promise<string> {
  const { id } = await startTestWork(db, testIssue("SCH-2"));
  await bindWorkItemRepository(db, id, repository);
  await applyWorkItemEvent(db, id, "dispatched");
  await applyWorkItemEvent(db, id, "turn_ended");
  await applyWorkItemEvent(db, id, "closeout_accepted");
  return id;
}

test("an item in merge_queue whose merge job is gone fails closed into a re-verify", async () => {
  const { db, close } = await tempStore();
  try {
    const merging = await mergeQueueItem(db);
    const finished = await enqueueJob(db, {
      queue: JOB_KIND.merge,
      payload: { itemId: merging, head: "h", summary: "s" },
      now: 0,
    });
    await exec(db, sql`UPDATE job SET status='dead', finished_at=0 WHERE id=${finished}`);
    const now = 10 * 60_000;
    await pickUpWork(db, now);
    await workspaceDispatch(db, { now });
    assert.equal((await getWorkItem(db, merging))?.state, "verifying");
    const job = await claimNextJob(db, { now, queues: [JOB_KIND.reverify] });
    assert.equal(job?.queue, JOB_KIND.reverify);
    assert.deepEqual(job?.payload, {
      itemId: merging,
      runId: null,
      recheckHead: true,
      failClosed: true,
    });
    assert.equal((await postedTexts(db)).filter((text) => text.itemId === merging).length, 1);
  } finally {
    await close();
  }
});

test("an item in merge_queue with a parked merge job is left in the queue", async () => {
  const { db, close } = await tempStore();
  try {
    const waiting = await mergeQueueItem(db);
    await enqueueJob(db, {
      queue: JOB_KIND.merge,
      payload: { itemId: waiting, head: "h", summary: "s" },
      now: 0,
      runAt: 60 * 60_000,
    });
    const older = await enqueueJob(db, {
      queue: JOB_KIND.reverify,
      payload: { itemId: waiting },
      now: 0,
    });
    await exec(db, sql`UPDATE job SET status='done', finished_at=0 WHERE id=${older}`);
    await pickUpWork(db, 10 * 60_000);
    await workspaceDispatch(db, { now: 10 * 60_000 });
    assert.equal((await getWorkItem(db, waiting))?.state, "merge_queue");
    const pending = await db.run((q) =>
      q.all(
        q.orm
          .select()
          .from(q.t.job)
          .where(sql`${q.t.job.queue}=${JOB_KIND.reverify} AND ${q.t.job.status}='pending'`),
      ),
    );
    assert.deepEqual(pending, []);
  } finally {
    await close();
  }
});
