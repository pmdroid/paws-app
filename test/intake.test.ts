import { expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { WORK_ITEM_STATES } from "../src/core";
import { tempStore } from "./pglite";

test("the migrated schema accepts every work-item state", async () => {
  const { db, close } = await tempStore();
  try {
    const check = await db.run((q) =>
      q.one(
        q.orm
          .select({ definition: sql<string>`pg_get_constraintdef(oid)` })
          .from(sql`pg_constraint`)
          .where(sql`conname = 'work_item_check_1'`),
      ),
    );
    for (const state of WORK_ITEM_STATES) expect(check?.definition).toContain(`'${state}'`);
  } finally {
    await close();
  }
});
