import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { listTaskBlockersOfSteps } from "../src/db";
import { blockIssues } from "./pglite-fixtures";
import { rows, tempStore } from "./pglite";

describe("task blocks", () => {
  test("lists the blockers of the asked issues in order", async () => {
    const { db, close } = await tempStore();
    await blockIssues(db, ["m", "a"], ["a-blocker", "a"], ["z", "b"]);
    const blockers = await db.run((q) => listTaskBlockersOfSteps(q, ["a", "missing"]));
    expect([...blockers]).toEqual([["a", ["a-blocker", "m"]]]);
    await close();
  });

  test("rejects a self block", async () => {
    const { db, close } = await tempStore();
    await expect(blockIssues(db, ["a", "a"])).rejects.toMatchObject({
      cause: { message: expect.stringContaining("violates check constraint") },
    });
    await close();
  });

  test("work item has an owner column and no project start column", async () => {
    const { db, close } = await tempStore();
    const columns = await rows<{ column_name: string }>(
      db,
      sql`SELECT column_name FROM information_schema.columns WHERE table_name = 'work_item'`,
    );
    const names = columns.map((column) => column.column_name);
    expect(names).toContain("owner_user_id");
    expect(names).not.toContain("project_approval_id");
    const foreignKeys = await rows<{ from: string; table: string; to: string }>(
      db,
      sql`SELECT kcu.column_name AS "from", ccu.table_name AS "table", ccu.column_name AS "to"
          FROM information_schema.table_constraints tc
          JOIN information_schema.key_column_usage kcu ON kcu.constraint_name = tc.constraint_name
          JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name = tc.constraint_name
          WHERE tc.table_name = 'work_item' AND tc.constraint_type = 'FOREIGN KEY'`,
    );
    expect(foreignKeys).toContainEqual(
      expect.objectContaining({ from: "owner_user_id", table: "workspace_user", to: "id" }),
    );
    await close();
  });
});
