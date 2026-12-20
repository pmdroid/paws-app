import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { insertQueuedItem } from "../src/db";
import { sweepTemporaryFiles } from "../src/storage-cleanup";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 20, 12);
const ACTIVE = "01KAAAAAAAAAAAAAAAAAAAAAAA";
const DONE = "01KBBBBBBBBBBBBBBBBBBBBBBB";
const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

test("the startup sweep deletes temporary files older than a day unless their item is at work", async () => {
  const home = tempHome();
  const tmpDir = join(home, "tmp");
  mkdirSync(tmpDir);
  const { db, close } = await tempStore();
  cleanups.push(close, () => rmSync(home, { recursive: true, force: true }));
  await insertQueuedItem(db, { id: ACTIVE, now: NOW });
  await insertQueuedItem(db, { id: DONE, now: NOW });
  await db.run((q) =>
    q.exec(q.orm.update(q.t.workItem).set({ state: "completed" }).where(eq(q.t.workItem.id, DONE))),
  );
  const file = (name: string, ageHours: number) => {
    const path = join(tmpDir, name);
    writeFileSync(path, "x");
    const seconds = (NOW - ageHours * HOUR) / 1000;
    utimesSync(path, seconds, seconds);
  };
  file(`paws-run-${ACTIVE}-a`, 48);
  file(`paws-run-${DONE}-old`, 48);
  file(`paws-run-${DONE}-new`, 2);
  file("unknown-recent", 48);
  file("unknown-old", 24 * 8);

  const deleted = await sweepTemporaryFiles({ paths: { tmpDir }, store: db, now: NOW });
  expect(deleted.toSorted()).toEqual([`paws-run-${DONE}-old`, "unknown-old"]);
  expect(readdirSync(tmpDir).toSorted()).toEqual([
    `paws-run-${ACTIVE}-a`,
    `paws-run-${DONE}-new`,
    "unknown-recent",
  ]);
  expect(
    await sweepTemporaryFiles({ paths: { tmpDir: join(home, "missing") }, store: db }),
  ).toEqual([]);
});
