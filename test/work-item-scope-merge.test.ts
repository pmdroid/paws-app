import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeClock } from "../src/core";
import {
  getTaskMergeSettings,
  insertQueuedItem,
  JobLoop,
  OutboxDispatcher,
  saveWorkItemLabelsSteps,
  saveWorkItemProject,
  type WorkItemRecord,
} from "../src/db";
import { createFakeTracker } from "../src/linear";
import { attachOrchestrator } from "../src/loop";
import type { OrderCapabilities } from "../src/merge";
import { tempStore } from "./pglite";

type Operations = {
  mergeSettingsFor(item: WorkItemRecord): Promise<unknown>;
  orderCapabilities(itemId: string): OrderCapabilities;
};

async function fixture(withTracker: boolean) {
  const root = await mkdtemp(join(tmpdir(), "paws-work-item-scope-"));
  const { db, close } = await tempStore();
  const clock = new FakeClock(1_000);
  const tracker = createFakeTracker();
  const orchestrator = attachOrchestrator({
    store: db,
    jobs: new JobLoop(db, clock),
    outbox: new OutboxDispatcher(db, clock),
    pawsRoot: root,
    clock,
    ...(withTracker ? { tracker } : {}),
  });
  const item = await insertQueuedItem(db, { id: "item-4218", sessionKey: "" });
  await saveWorkItemProject(db, item.id, { id: "billing", name: "Billing" });
  await db.run((q) => saveWorkItemLabelsSteps(q, item.id, ["needs deploy", "web"]));
  return {
    db,
    tracker,
    item,
    operations: orchestrator as unknown as Operations,
    async close() {
      await close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("an item without Linear joins the merge lane of the project set on it", async () => {
  const f = await fixture(false);
  try {
    expect(await f.operations.orderCapabilities(f.item.id).mergeLane(f.item)).toBe("billing:");
  } finally {
    await f.close();
  }
});

test("without Linear, merge settings match on the item's own project and labels", async () => {
  const f = await fixture(false);
  try {
    await f.operations.mergeSettingsFor(f.item);
    expect((await getTaskMergeSettings(f.db, f.item.id))?.resolved).toMatchObject({
      projectId: "billing",
      labels: ["needs deploy", "web"],
    });
  } finally {
    await f.close();
  }
});

test("with Linear, merge settings still match on what Linear reports for the issue", async () => {
  const f = await fixture(true);
  try {
    f.tracker.issueMergeContext = async () => ({
      projectId: "linear-project",
      labels: ["Backend"],
    });
    await f.operations.mergeSettingsFor(f.item);
    expect((await getTaskMergeSettings(f.db, f.item.id))?.resolved).toMatchObject({
      projectId: "linear-project",
      labels: ["Backend"],
    });
  } finally {
    await f.close();
  }
});
