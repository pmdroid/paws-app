import { expect, test } from "bun:test";
import { acceptanceSnapshotSteps, getWorkItem, saveUnstartedWorkTextSteps } from "../src/db";
import { tempStore } from "./pglite";
import { startTestWork, testIssue } from "./start-work";

test("started work keeps the full brief and its acceptance criteria word for word", async () => {
  const { db, close } = await tempStore();
  try {
    const description = "Full body\n雪\n\n## Acceptance criteria\nBODY_ONLY_37";
    const { id } = await startTestWork(
      db,
      testIssue("CHILD-2", {
        title: "Child",
        description,
        acceptanceCriteria: "Explicit child criterion",
      }),
    );
    expect((await getWorkItem(db, id))?.brief).toMatchObject({
      issue: { title: "Child", description, acceptanceCriteria: "Explicit child criterion" },
      epic: null,
    });
  } finally {
    await close();
  }
});

test("refreshing before the first run updates the brief and scenarios together", async () => {
  const { db, close } = await tempStore();
  try {
    const { id } = await startTestWork(
      db,
      testIssue("ENG-7", { title: "Scope", description: "## Done\n- Keep ties" }),
    );
    const item = await getWorkItem(db, id);
    if (!item?.brief) throw new Error("Expected a brief");
    const before = await db.run((q) => acceptanceSnapshotSteps(q, id));
    expect(before?.scenarios).toEqual([{ id: "scenario-1", text: "Keep ties" }]);
    const issue = { ...item.brief.issue, description: "## Done\n- Drop ties" };
    await db.run((q) =>
      saveUnstartedWorkTextSteps(q, id, { title: item.title, brief: { ...item.brief!, issue } }),
    );
    expect((await getWorkItem(db, id))?.brief?.issue.description).toBe(issue.description);
    const after = await db.run((q) => acceptanceSnapshotSteps(q, id));
    expect(after?.scenarios).toEqual([{ id: "scenario-1", text: "Drop ties" }]);
    expect(after?.hash).not.toBe(before?.hash);
  } finally {
    await close();
  }
});
