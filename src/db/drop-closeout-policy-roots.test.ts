import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { PG_MIGRATIONS_FOLDER, readSetting, updateSetting, type Db } from "./index";
import { rows, tempStore } from "../../test/pglite";

const MIGRATION = readFileSync(
  join(PG_MIGRATIONS_FOLDER, "0074_drop_closeout_policy_roots.sql"),
  "utf8",
);

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

async function store(): Promise<Db> {
  const opened = await tempStore();
  close = opened.close;
  return opened.db;
}

async function migrate(db: Db) {
  for (const statement of MIGRATION.split("--> statement-breakpoint"))
    await rows(db, sql.raw(statement));
}

const PROJECTS = { "a/b": { policy_root: "/srv/policies/b" } };

test("the migration deletes saved Closeout policy roots and keeps other settings", async () => {
  const db = await store();
  const merge = JSON.stringify({ order: "queue", main_moved: "closeout" });
  await updateSetting(db, "settings.closeout", () => JSON.stringify({ projects: PROJECTS }));
  await updateSetting(db, "settings.merge", () => merge);
  await updateSetting(db, "config.toml", () => "[queue]\nstart_timeout_hours = 12\n");

  await migrate(db);

  expect(await readSetting(db, "settings.closeout")).toBeNull();
  expect(await readSetting(db, "settings.merge")).toBe(merge);
  expect(await readSetting(db, "config.toml")).toBe("[queue]\nstart_timeout_hours = 12\n");
});

test("the migration keeps other keys of the closeout section", async () => {
  const db = await store();
  await updateSetting(db, "settings.closeout", () =>
    JSON.stringify({ projects: PROJECTS, note: "kept" }),
  );

  await migrate(db);

  expect(JSON.parse((await readSetting(db, "settings.closeout"))!)).toEqual({ note: "kept" });
  await migrate(db);
  expect(JSON.parse((await readSetting(db, "settings.closeout"))!)).toEqual({ note: "kept" });
});

test("a closeout section without policy roots is left alone", async () => {
  const db = await store();
  await updateSetting(db, "settings.closeout", () => "{}");

  await migrate(db);

  expect(await readSetting(db, "settings.closeout")).toBe("{}");
});
