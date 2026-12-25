import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  applyWorkItemEvent,
  bindLinearSessionTask,
  getTaskModeSteps,
  recordLinearInstallation,
  saveTaskModeSteps,
} from "../src/db";
import { createItemReconciler, intakeDelegatedIssue, type ItemChanges } from "../src/intake";
import { createFakeLinearIssueLifecycle, createFakeTracker } from "../src/linear";
import type { EpicSnapshot, LinearSubIssue } from "../src/core";
import type { WorkBrief } from "../src/core";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

const child = (id: string, stateType = "unstarted"): LinearSubIssue => ({
  linearIssueId: id,
  identifier: `SCOPE-${id}`,
  title: `Child ${id}`,
  description: "Child criteria",
  teamId: "team",
  stateType,
});

function parent(subIssues: LinearSubIssue[]): EpicSnapshot {
  return {
    linearIssueId: "parent",
    identifier: "SCOPE-1",
    title: "Parent",
    description: "Parent criteria",
    teamId: "team",
    stateType: "started",
    subIssues,
  };
}

async function delegate(
  snapshot: EpicSnapshot,
  options: { singleIssue?: boolean; issueVmIntake?: boolean } = {},
) {
  const { db, close } = await tempStore();
  closers.push(close);
  const tracker = createFakeTracker([snapshot]);
  const lifecycle = createFakeLinearIssueLifecycle({
    id: "parent",
    teamId: "team",
    stateType: "started",
    assigneeId: null,
    delegateId: "app",
  });
  for (const issue of snapshot.subIssues)
    lifecycle.issues.set(issue.linearIssueId, {
      ...lifecycle.issue,
      id: issue.linearIssueId,
      stateType: issue.stateType ?? "unstarted",
    });
  const intake = await intakeDelegatedIssue(db, tracker, {
    linearIssueId: "parent",
    now: 1000,
    ...options,
  });
  if (!intake.ok) throw new Error("intake refused");
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workspace)
      .values({ id: "workspace", linearOrganizationId: "org", name: "Workspace", createdAt: 1000 }),
  );
  await recordLinearInstallation(db, {
    organizationId: "org",
    oauthClientId: "client",
    appUserId: "app",
    sessionId: "session",
    teamId: "team",
    observedAtMs: 1000,
  });
  await bindLinearSessionTask(db, "session", intake.delegation.id);
  const changes: ItemChanges[] = [];
  const reconciler = createItemReconciler({
    store: db,
    tracker,
    lifecycle,
    *onChanges(_q, change) {
      yield* [];
      changes.push(change);
    },
  });
  closers.unshift(() => reconciler.close());
  const items = () =>
    db
      .run((q) =>
        q.all(
          q.orm
            .select({
              id: q.t.workItem.id,
              issueId: q.t.workItem.linearIssueId,
              state: q.t.workItem.state,
              brief: q.t.workItem.brief,
              present: q.t.workItemSpecification.present,
            })
            .from(q.t.workItem)
            .leftJoin(
              q.t.workItemSpecification,
              eq(q.t.workItemSpecification.itemId, q.t.workItem.id),
            )
            .where(eq(q.t.workItem.delegationId, intake.delegation.id))
            .orderBy(q.t.workItem.id),
        ),
      )
      .then((rows) =>
        rows.map((row) => ({ ...row, brief: row.brief as Partial<WorkBrief> | null })),
      );
  return { db, tracker, lifecycle, intake, reconciler, changes, items };
}

const unchanged = (change: ItemChanges | undefined) =>
  expect({
    added: change?.addedItemIds,
    removed: change?.removedItemIds,
    spec: change?.specChangedItemIds,
    canceled: change?.canceledItemIds,
  }).toEqual({ added: [], removed: [], spec: [], canceled: [] });

for (const mode of ["plan", "answer", "artifact"] as const)
  for (const read of ["cached", "fresh"] as const)
    test(`a ${mode} request on a parent keeps its item through an unchanged ${read} refresh`, async () => {
      const snapshot = parent([child("a")]);
      const { db, intake, reconciler, changes, items } = await delegate(snapshot, {
        singleIssue: true,
      });
      const itemId = intake.items[0]!.id;
      expect(intake.items.map((item) => item.linearIssueId)).toEqual(["parent"]);
      await db.transaction((q) => saveTaskModeSteps(q, itemId, mode));
      const before = await items();
      for (let pass = 0; pass < 2; pass++) {
        await reconciler.reconcile({
          itemId,
          workspaceId: "workspace",
          ...(read === "cached" ? { known: { snapshot, edges: [] } } : {}),
        });
        unchanged(changes.at(-1));
      }
      expect(await items()).toEqual(before.map((item) => ({ ...item, present: 1 })));
      expect(await db.run((q) => getTaskModeSteps(q, itemId))).toBe(mode);
    });

test("a response-mode parent delegated before scopes were stored stays on the parent", async () => {
  const { db, intake, reconciler, changes, items } = await delegate(parent([child("a")]), {
    singleIssue: true,
  });
  const itemId = intake.items[0]!.id;
  await db.run((q) => q.exec(q.orm.delete(q.t.delegationScope)));
  await db.transaction((q) => saveTaskModeSteps(q, itemId, "plan"));
  await reconciler.reconcile({ itemId, workspaceId: "workspace" });
  unchanged(changes.at(-1));
  expect((await items()).map((item) => item.issueId)).toEqual(["parent"]);
});

test("a parent whose only child is completed gets no work for that child on refresh", async () => {
  const { intake, reconciler, changes, items } = await delegate(
    parent([child("done", "completed")]),
  );
  expect(intake.items.map((item) => item.linearIssueId)).toEqual(["parent"]);
  await reconciler.reconcile({ itemId: intake.items[0]!.id, workspaceId: "workspace" });
  unchanged(changes.at(-1));
  expect((await items()).map((item) => [item.issueId, item.state])).toEqual([["parent", "queued"]]);
});

test("a multi-issue delegation adds new open children and keeps finished ones", async () => {
  const { db, tracker, lifecycle, intake, reconciler, changes, items } = await delegate(
    parent([child("a"), child("b"), child("done", "completed")]),
  );
  expect(intake.items.map((item) => item.linearIssueId)).toEqual(["a", "b"]);
  const [a] = intake.items;
  await applyWorkItemEvent(db, a!.id, "cancel");
  tracker.epics.get("parent")!.subIssues = [
    child("a", "completed"),
    child("b"),
    child("done", "completed"),
    child("c"),
  ];
  lifecycle.issues.set("c", { ...lifecycle.issue, id: "c", stateType: "unstarted" });
  await reconciler.reconcile({ itemId: intake.items[1]!.id, workspaceId: "workspace" });
  const change = changes.at(-1)!;
  expect(change.removedItemIds).toEqual([]);
  expect(change.addedItemIds).toHaveLength(1);
  expect((await items()).map((item) => [item.issueId, item.state, item.present])).toEqual([
    ["a", "cancelled", 1],
    ["b", "queued", 1],
    ["c", "queued", 1],
  ]);
});

test("an issue VM intake keeps its routing through a refresh", async () => {
  const snapshot = parent([child("a")]);
  const { intake, reconciler, changes, items } = await delegate(snapshot, {
    singleIssue: true,
    issueVmIntake: true,
  });
  const itemId = intake.items[0]!.id;
  for (const known of [{ snapshot, edges: [] }, undefined]) {
    await reconciler.reconcile({ itemId, workspaceId: "workspace", ...(known ? { known } : {}) });
    unchanged(changes.at(-1));
  }
  expect((await items()).map((item) => [item.issueId, item.brief?.issueVmIntake])).toEqual([
    ["parent", true],
  ]);
});

test("a lone issue keeps its issue VM routing when its description changes", async () => {
  const { tracker, intake, reconciler, changes, items } = await delegate(parent([]), {
    issueVmIntake: true,
  });
  const itemId = intake.items[0]!.id;
  tracker.epics.get("parent")!.description = "New criteria";
  await reconciler.reconcile({ itemId, workspaceId: "workspace" });
  expect(changes.at(-1)?.specChangedItemIds).toEqual([itemId]);
  const [item] = await items();
  expect(item?.brief).toMatchObject({
    issue: { description: "New criteria" },
    issueVmIntake: true,
  });
});
