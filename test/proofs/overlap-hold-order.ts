import { basename, dirname } from "node:path";
import { eq } from "drizzle-orm";
import { readAlerts } from "../../src/alerts";
import * as store from "../../src/db";
import { createFakeRepositoryConfigReader } from "../../src/repository-config";
import { workspaceDispatchPg } from "../fake-workspace";
import { saveChangedPaths } from "../pglite-fixtures";
import type { Proof } from "./harness";

const repository = createFakeRepositoryConfigReader();

export default {
  covers: ["src/scheduler/scheduler.ts", "src/db/item-hold.ts"],
  summary:
    "Overlapping candidates form a one-way chain. A stalled blocker raises a warning and a paws.yaml parallel_files exemption releases its waiter.",
  config: "[merge]\nconflict_prone_after = 1\n",
  readRepositoryConfig: (mirror) =>
    repository.read(`${basename(dirname(mirror))}/${basename(mirror, ".git")}`),
  agent: () => [],
  async run(proof) {
    const db = proof.store;
    const now = Date.now();
    const repo = { owner: "o", repo: "r", remoteUrl: "https://github.com/o/r" };
    const paths = { A: ["a.ts"], B: ["a.ts", "b.ts"], C: ["b.ts"] };
    for (const [id, files] of Object.entries(paths)) {
      await store.insertQueuedItem(db, { id, now });
      await store.bindWorkItemRepository(db, id, repo);
      await saveChangedPaths(db, { itemId: id, head: id, paths: files, recordedAt: now });
    }
    await store.recordRebaseReturn(db, {
      itemId: "A",
      jobId: 1,
      candidate: "old",
      reason: "merge",
      files: paths.B,
      recordedAt: now,
    });
    await store.insertQueuedItem(db, { id: "old-A" });
    await db.run((q) =>
      q.exec(
        q.orm
          .update(q.t.workItem)
          .set({ state: "cancelled", linearIdentifier: "A" })
          .where(eq(q.t.workItem.id, "old-A")),
      ),
    );
    const conflictProne = { conflicts: 1, days: 7 };
    const admitted = await workspaceDispatchPg(db, { now, conflictProne });
    const edges = (await store.listItemHolds(db)).map((h) => `${h.itemId}->${h.blockers[0]}`);
    const ordered = Bun.deepEquals(admitted, ["A"]) && Bun.deepEquals(edges, ["B->A", "C->B"]);
    proof.expect("A starts while B waits for A and C waits for B", ordered, { admitted, edges });
    const warnings = (await readAlerts(db, now + 7_200_001)).filter(
      (a) => a.id === "overlap_hold_stuck:A" || a.id === "overlap_hold_stuck:old-A",
    );
    proof.expect(
      "Only the current A raises a warning",
      warnings.length === 1 &&
        warnings[0]?.id === "overlap_hold_stuck:A" &&
        warnings[0].severity === "warning",
      warnings,
    );
    repository.files.set("o/r", "version: 1\nmerge:\n  parallel_files: [a.ts]\n");
    await proof.dispatch();
    const remaining = await store.listItemHolds(db);
    proof.expect(
      "The paws.yaml exemption releases B and leaves C waiting on b.ts",
      !remaining.some((hold) => hold.itemId === "B") &&
        remaining.some((hold) => hold.itemId === "C" && hold.blockers.includes("B")),
      { calls: repository.calls, remaining },
    );
  },
} satisfies Proof;
