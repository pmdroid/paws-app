import { expect, test } from "bun:test";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import {
  saveTaskMode,
  insertQueuedItem,
  beginImplementRun,
  completeArtifactTaskSteps,
  getWorkItem,
  listOutbox,
  openPawsStore,
} from "../src/db";
import { addWorkItemFile } from "../src/work-files";
import { tempHome } from "./helpers";
import { copyMigratedPglite, tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";

test("artifact completion requires uploaded deliverables and survives database reopen", async () => {
  const pgliteDir = join(tempHome(), "pglite");
  await copyMigratedPglite(pgliteDir);
  const open = await openPawsStore({ url: null, pgliteDir });
  const db = open.store;
  const item = await insertQueuedItem(db, { id: "ENG-1", sessionKey: "session" });
  const run = (await beginImplementRun(db, item.id, 1)).run;
  await saveTaskMode(db, item.id, "artifact");
  await expect(
    db.transaction((q) => completeArtifactTaskSteps(q, item.id, "Done")),
  ).rejects.toThrow("uploaded deliverable");
  await seed(db, (q) =>
    q.orm.insert(q.t.linearArtifact).values({
      id: "artifact",
      itemId: item.id,
      runId: run.id,
      path: "report.txt",
      displayName: "report.txt",
      mimeType: "text/plain",
      sizeBytes: 5,
      sha256: "digest",
      state: "pending",
      assetUrl: null,
      createdAt: 2,
    }),
  );
  await expect(
    db.transaction((q) => completeArtifactTaskSteps(q, item.id, "Done")),
  ).rejects.toThrow("uploaded deliverable");
  await seed(db, (q) => q.orm.update(q.t.linearArtifact).set({ state: "failed" }));
  await expect(
    db.transaction((q) => completeArtifactTaskSteps(q, item.id, "Done")),
  ).rejects.toThrow("uploaded deliverable");
  await seed(db, (q) =>
    q.orm
      .update(q.t.linearArtifact)
      .set({ state: "uploaded", assetUrl: "https://uploads.linear.app/report.txt" }),
  );
  await db.transaction((q) =>
    completeArtifactTaskSteps(q, item.id, "Here is the complete report.", 3),
  );
  await open.close();
  const reopened = await openPawsStore({ url: null, pgliteDir });
  const restored = reopened.store;
  try {
    expect((await getWorkItem(restored, item.id))?.state).toBe("completed");
    expect((await listOutbox(restored, "session")).map((row) => row.payload)).toEqual([
      {
        sessionId: "session",
        itemId: item.id,
        kind: "response",
        body: "Here is the complete report.",
      },
      { itemId: item.id, linearIssueId: item.linearIssueId, stateType: "completed" },
    ]);
    await expect(
      restored.transaction((q) => completeArtifactTaskSteps(q, item.id, "Duplicate")),
    ).rejects.toThrow("no longer running");
    expect(await listOutbox(restored, "session")).toHaveLength(2);
  } finally {
    await reopened.close();
  }
});

test("file work completes only once the agent published a file", async () => {
  const { db, close } = await tempStore();
  try {
    const item = await insertQueuedItem(db, { id: "PAWS-1" });
    await seed(db, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ linearIssueId: null, sessionKey: null })
        .where(eq(q.t.workItem.id, item.id)),
    );
    await beginImplementRun(db, item.id, 1);
    await saveTaskMode(db, item.id, "artifact");
    const storage = { root: tempHome(), objects: () => null, secrets: async () => false };
    const add = (direction: "input" | "output") =>
      addWorkItemFile(db, storage, {
        itemId: item.id,
        direction,
        source: direction === "input" ? "person" : "agent",
        filename: "shelves.csv",
        bytes: new TextEncoder().encode("shelf,widgets\n"),
      });
    const complete = () => db.transaction((q) => completeArtifactTaskSteps(q, item.id, "Done", 3));
    await expect(complete()).rejects.toThrow("published a file");
    expect((await add("input")).ok).toBe(true);
    await expect(complete()).rejects.toThrow("published a file");
    expect((await getWorkItem(db, item.id))?.state).toBe("running");
    expect((await add("output")).ok).toBe(true);
    await complete();
    expect((await getWorkItem(db, item.id))?.state).toBe("completed");
  } finally {
    await close();
  }
});
