import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { runDir } from "../src/acp";
import {
  beginImplementRun,
  getRunProfileSteps,
  insertQueuedItem,
  saveRunProfileSteps,
  type Db,
} from "../src/db";
import { backfillRunProfiles } from "../src/loop";
import { tempHome } from "./helpers";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";

const closes: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closes.splice(0)) await close();
});

const profile = (model: string) => ({
  profiles: {
    implementer: { agent: "claude", model },
    reviewer: { agent: "codex", model: "review" },
  },
  candidate: { session: "acme-session", model, provider: "anthropic" },
});

/** An Acme item whose current run saved its profile only as a file in `home`, as before 0063. */
async function legacyRun(db: Db, home: string, id: string, state: string, file: string) {
  await insertQueuedItem(db, { id, now: 1 });
  const { run } = await beginImplementRun(db, id, 1);
  await seed(db, (q) => q.orm.update(q.t.workItem).set({ state }).where(eq(q.t.workItem.id, id)));
  mkdirSync(runDir(home, run.id), { recursive: true });
  writeFileSync(join(runDir(home, run.id), "agent-profile.json"), file);
  return run.id;
}

test("an upgraded instance stores its legacy run profiles at start, so another instance can verify them", async () => {
  const { db, close } = await tempStore();
  closes.push(close);
  const home = tempHome();
  const verifying = await legacyRun(db, home, "acme-1", "verifying", JSON.stringify(profile("a")));
  const merged = await legacyRun(db, home, "acme-2", "merged", JSON.stringify(profile("b")));
  const newer = await legacyRun(db, home, "acme-3", "running", JSON.stringify(profile("old")));
  await db.run((q) => saveRunProfileSteps(q, newer, profile("new"), 2));
  const corrupt = await legacyRun(db, home, "acme-4", "awaiting_input", "{");

  expect(await backfillRunProfiles(db, home, 5)).toBe(1);

  const stored = (runId: string) => db.run((q) => getRunProfileSteps(q, runId));
  // The instance that takes acme-1 over has an empty home and reads the database.
  expect(await stored(verifying)).toEqual(profile("a"));
  expect(await stored(merged)).toBeNull();
  expect(await stored(newer)).toEqual(profile("new"));
  expect(await stored(corrupt)).toBeNull();
  expect(await backfillRunProfiles(db, home, 6)).toBe(0);
});
