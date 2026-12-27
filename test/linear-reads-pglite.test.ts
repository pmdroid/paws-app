import { expect, test } from "bun:test";
import {
  getTaskLinearReadEntrySteps,
  getTaskLinearReadSteps,
  keepTaskLinearReadSteps,
  linearProjectTeamsSteps,
} from "../src/db";
import { describePglite, insertWorkItem, seed } from "./pglite-fixtures";

describePglite((open) => {
  test("a task's Linear read keeps its latest value, parsed", async () => {
    const { db, close } = await open();
    try {
      await insertWorkItem(db, "item");
      const read = () => db.run((q) => getTaskLinearReadSteps(q, "item", "project_overview"));
      expect(await read()).toBeUndefined();
      await db.run((q) =>
        keepTaskLinearReadSteps(q, "item", "project_overview", { text: "a", n: [1] }, 1),
      );
      await db.run((q) => keepTaskLinearReadSteps(q, "item", "project_overview", "later", 2));
      expect(await read()).toBe("later");
      expect(
        await db.run((q) => getTaskLinearReadEntrySteps(q, "item", "project_overview")),
      ).toEqual({ value: "later", readAt: 2 });
      await db.run((q) => keepTaskLinearReadSteps(q, "item", "repository_hints", null, 3));
      expect(await db.run((q) => getTaskLinearReadSteps(q, "item", "repository_hints"))).toBeNull();
    } finally {
      await close();
    }
  });

  test("a project lists only its own saved teams, in order", async () => {
    const { db, close } = await open();
    try {
      await seed(
        db,
        (q) =>
          q.orm.insert(q.t.workspace).values({
            id: "w",
            linearOrganizationId: "o",
            name: "W",
            createdAt: 0,
          }),
        (q) =>
          q.orm.insert(q.t.linearProjectTeam).values(
            [
              ["p", "b"],
              ["p", "a"],
              ["other", "c"],
            ].map(([projectId, teamId]) => ({
              workspaceId: "w",
              projectId: projectId!,
              teamId: teamId!,
              seenAt: 1,
            })),
          ),
      );
      const teams = (workspaceId: string) =>
        db.run((q) => linearProjectTeamsSteps(q, workspaceId, "p"));
      expect(await teams("w")).toEqual(["a", "b"]);
      expect(await teams("elsewhere")).toEqual([]);
    } finally {
      await close();
    }
  });
});
