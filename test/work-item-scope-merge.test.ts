import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { FakeClock } from "../src/core";
import {
  getTaskMergeSettings,
  insertQueuedItem,
  JobLoop,
  OutboxDispatcher,
  saveWorkItemProject,
  type WorkItemRecord,
} from "../src/db";
import { attachOrchestrator } from "../src/loop";
import type { OrderCapabilities } from "../src/merge";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";

type Operations = {
  mergeSettingsFor(item: WorkItemRecord): Promise<unknown>;
  orderCapabilities(itemId: string): OrderCapabilities;
};

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "paws-work-item-scope-"));
  const { db, close } = await tempStore();
  const clock = new FakeClock(1_000);
  const orchestrator = attachOrchestrator({
    store: db,
    jobs: new JobLoop(db, clock),
    outbox: new OutboxDispatcher(db, clock),
    pawsRoot: root,
    clock,
  });
  const item = await insertQueuedItem(db, { id: "item-4218" });
  await saveWorkItemProject(db, item.id, { id: "billing", name: "Billing" });
  await seed(db, (q) =>
    q.orm
      .update(q.t.workItem)
      .set({ labels: ["needs deploy", "web"] })
      .where(eq(q.t.workItem.id, item.id)),
  );
  return {
    db,
    item,
    operations: orchestrator as unknown as Operations,
    async close() {
      await close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("an item joins the merge lane of the project set on it", async () => {
  const f = await fixture();
  try {
    expect(await f.operations.orderCapabilities(f.item.id).mergeLane(f.item)).toBe("billing:");
  } finally {
    await f.close();
  }
});

test("merge settings match on the item's own project and labels", async () => {
  const f = await fixture();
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
