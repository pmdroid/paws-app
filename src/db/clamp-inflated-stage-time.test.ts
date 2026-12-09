import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { PG_MIGRATIONS_FOLDER, getWorkItem, insertQueuedItem } from "./index";
import { seed } from "../../test/pglite-fixtures";
import { rows, tempStore } from "../../test/pglite";

const MIGRATION = readFileSync(
  join(PG_MIGRATIONS_FOLDER, "0120_clamp_inflated_stage_time.sql"),
  "utf8",
);
const MINUTE = 60_000;
const INFLATED = 226 * MINUTE;

test("active items are clamped to their age and every stored mono baseline is cleared", async () => {
  const { db, close } = await tempStore();
  const createdAt = Date.now() - 30 * MINUTE;
  const active = await insertQueuedItem(db, { id: "active", now: createdAt });
  const merged = await insertQueuedItem(db, { id: "merged", now: createdAt });
  for (const [id, state] of [
    [active.id, "running"],
    [merged.id, "merged"],
  ] as const)
    await seed(db, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ state, implementMs: INFLATED, awakeMs: INFLATED, agentMs: INFLATED, lastMonoMs: 5 })
        .where(eq(q.t.workItem.id, id)),
    );

  for (const statement of MIGRATION.split("--> statement-breakpoint"))
    await rows(db, sql.raw(statement));

  const clamped = (await getWorkItem(db, active.id))!;
  expect(clamped.implementMs).toBeGreaterThanOrEqual(30 * MINUTE);
  expect(clamped.implementMs).toBeLessThan(31 * MINUTE);
  expect(clamped.awakeMs).toBe(clamped.implementMs);
  expect(clamped.lastMonoMs).toBeNull();
  const untouched = (await getWorkItem(db, merged.id))!;
  expect(untouched.implementMs).toBe(INFLATED);
  expect(untouched.lastMonoMs).toBeNull();
  await close();
});
