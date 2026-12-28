import assert from "node:assert/strict";
import { test } from "bun:test";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db";
import { savedWithoutCode, seed } from "./pglite-fixtures";
import { confirmFakeMergePg, workspaceAdmission } from "./fake-workspace";
import { tempStore } from "./pglite";

function item(
  db: Db,
  input: { id: string; delegationId?: string; state?: string; position?: number },
) {
  return seed(db, (q) =>
    q.orm.insert(q.t.workItem).values({
      id: input.id,
      delegationId: input.delegationId ?? "delegation",
      linearIssueId: `issue-${input.id}`,
      linearIdentifier: input.id,
      title: input.id,
      state: input.state ?? "queued",
      branchName: `paws/${input.id}`,
      position: input.position ?? 0,
      createdAt: 0,
    }),
  );
}

function block(db: Db, blocker: string, blocked: string) {
  return seed(db, (q) =>
    q.orm.insert(q.t.workDependency).values({
      blockerKind: "item",
      blockerRef: blocker,
      blockedKind: "item",
      blockedRef: blocked,
    }),
  );
}

function setState(db: Db, id: string, state: string) {
  return seed(db, (q) => q.orm.update(q.t.workItem).set({ state }).where(eq(q.t.workItem.id, id)));
}

test("an Item starts once its blocker in the delegation merged", async () => {
  const { db, close } = await tempStore();
  try {
    await item(db, { id: "blocker", state: "running" });
    await item(db, { id: "blocked", position: 1 });
    await block(db, "blocker", "blocked");
    const admission = workspaceAdmission(db);
    assert.deepEqual(await admission.canStart("blocked"), { ok: false, held: "blocked" });
    await setState(db, "blocker", "merged");
    assert.deepEqual(await admission.canStart("blocked"), { ok: false, held: "blocked" });
    await confirmFakeMergePg(db, "blocker");
    assert.deepEqual(await admission.canStart("blocked"), { ok: true });
  } finally {
    await close();
  }
});

test("a completed blocker satisfies the Block only for saved work without code", async () => {
  const { db, close } = await tempStore();
  try {
    await item(db, { id: "blocker", state: "completed" });
    await item(db, { id: "blocked", position: 1 });
    await block(db, "blocker", "blocked");
    const admission = workspaceAdmission(db);
    assert.deepEqual(await admission.canStart("blocked"), { ok: false, held: "blocked" });
    await db.run((q) => savedWithoutCode(q, "blocker"));
    assert.deepEqual(await admission.canStart("blocked"), { ok: true });
  } finally {
    await close();
  }
});

test("a merge waits for an unmerged blocker and passes once it merged", async () => {
  const { db, close } = await tempStore();
  try {
    await item(db, { id: "blocker", state: "verifying" });
    await item(db, { id: "blocked", state: "merge_queue", position: 1 });
    await block(db, "blocker", "blocked");
    const admission = workspaceAdmission(db);
    assert.deepEqual(await admission.canMerge("blocked"), { ok: false, held: "blocked" });
    await setState(db, "blocker", "merged");
    await confirmFakeMergePg(db, "blocker");
    assert.deepEqual(await admission.canMerge("blocked"), { ok: true });
  } finally {
    await close();
  }
});

test("project authority holds start and merge whatever its blockers say", async () => {
  const { db, close } = await tempStore();
  try {
    await item(db, { id: "held", state: "merge_queue" });
    const admission = workspaceAdmission(db, { authority: (id) => id !== "delegation" });
    assert.deepEqual(await admission.canStart("held"), { ok: false, held: "project" });
    assert.deepEqual(await admission.canMerge("held"), { ok: false, held: "project" });
    assert.equal(admission.canDispatchDelegation("delegation"), false);
    assert.equal(admission.canDispatchDelegation("other"), true);
  } finally {
    await close();
  }
});

test("missing and cancel requested Items are held", async () => {
  const { db, close } = await tempStore();
  try {
    await item(db, { id: "stopping" });
    await seed(db, (q) =>
      q.orm.update(q.t.workItem).set({ cancelRequested: 1 }).where(eq(q.t.workItem.id, "stopping")),
    );
    const admission = workspaceAdmission(db);
    assert.deepEqual(await admission.canStart("absent"), { ok: false, held: "missing" });
    assert.deepEqual(await admission.canStart("stopping"), { ok: false, held: "cancelled" });
    assert.deepEqual(await admission.canMerge("stopping"), { ok: false, held: "cancelled" });
  } finally {
    await close();
  }
});
