import { describe, expect, test } from "bun:test";
import { MAIN_MOVED } from "../src/config";
import { getTaskMergeSettingsSteps, keepTaskMergeSettingsSteps } from "../src/db";
import { describePglite, insertWorkItem } from "./pglite-fixtures";
import { pgliteDb } from "./pglite";

describePglite((open) => {
  test("each main_moved mode round-trips, and a task keeps the merge settings it resolved first", async () => {
    const { db, close } = await open();
    try {
      const settings = MAIN_MOVED.map(
        (mainMoved) =>
          [
            `item-${mainMoved}`,
            { order: "queue", mainMoved, resolved: { order: "default" } },
          ] as const,
      );
      for (const [itemId] of settings) await insertWorkItem(db, itemId);
      expect(await db.run((q) => getTaskMergeSettingsSteps(q, "item-ci"))).toBeNull();
      for (const [itemId, kept] of settings)
        await db.run((q) => keepTaskMergeSettingsSteps(q, itemId, kept, 10));
      await db.run((q) =>
        keepTaskMergeSettingsSteps(
          q,
          "item-ci",
          { order: "ci-green", mainMoved: "closeout", resolved: {} },
          20,
        ),
      );
      for (const [itemId, kept] of settings)
        expect(await db.run((q) => getTaskMergeSettingsSteps(q, itemId))).toEqual(kept);
    } finally {
      await close();
    }
  });
});

function quotedValues(definition: string): string[] {
  return [...definition.matchAll(/'([^']+)'/g)].map((match) => match[1]!).sort();
}

describe("work_item_merge_settings_check_2", () => {
  const expected = [...MAIN_MOVED].sort();

  test("lists the MAIN_MOVED values on Postgres", async () => {
    const pg = await pgliteDb();
    try {
      const { rows } = await pg.$client.query<{ definition: string }>(
        "SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conname = 'work_item_merge_settings_check_2'",
      );
      expect(rows).toHaveLength(1);
      expect(quotedValues(rows[0]!.definition.replaceAll("::text", ""))).toEqual(expected);
    } finally {
      await pg.$client.close();
    }
  });
});
