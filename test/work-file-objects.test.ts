import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getEvidenceObject, insertQueuedItem, saveEvidenceObject, type Db } from "../src/db";
import { WORK_ITEM_FILE_OBJECT_PREFIX } from "../src/evidence";
import { createFakeRunFileObjects, RUN_FILE_CHUNK_BYTES } from "../src/run-files";
import {
  addWorkItemFile,
  moveWorkItemFilesToObjects,
  readWorkItemFile,
  sweepWorkItemFileObjects,
  WORK_FILE_ORPHAN_AGE_MS,
  type WorkFileStorage,
} from "../src/work-files";
import { tempStore } from "./pglite";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
});

const HOUR = 60 * 60 * 1000;
const NOW = 1_000 * HOUR;
const HEAD = "c".repeat(40);
const REPORT = new Uint8Array(RUN_FILE_CHUNK_BYTES + 500);
for (let index = 0; index < REPORT.length; index++) REPORT[index] = 0x61 + (index % 26);

async function setup(configured: { on: boolean }) {
  const { db, close } = await tempStore();
  cleanups.push(close);
  await insertQueuedItem(db, { id: "item-acme", sessionKey: "session-acme" });
  const root = mkdtempSync(join(tmpdir(), "paws-work-file-objects-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const s3 = createFakeRunFileObjects();
  const storage: WorkFileStorage = {
    root,
    objects: () => (configured.on ? s3 : null),
    secrets: async () => false,
  };
  return { db, s3, storage };
}

async function addReport(db: Db, storage: WorkFileStorage, now: number) {
  const added = await addWorkItemFile(db, storage, {
    itemId: "item-acme",
    direction: "input",
    source: "person",
    filename: "report.txt",
    bytes: REPORT,
    now,
  });
  if (!added.ok) throw new Error(added.refusal.message);
  return added.file;
}

async function storeObject(
  db: Db,
  s3: ReturnType<typeof createFakeRunFileObjects>,
  id: string,
  prefix: string,
  storedAt: number,
) {
  await s3.write(`${prefix}/0`, new Uint8Array(RUN_FILE_CHUNK_BYTES));
  await s3.write(`${prefix}/1`, new Uint8Array(10));
  await saveEvidenceObject(db, { id, prefix, sizeBytes: RUN_FILE_CHUNK_BYTES + 10, storedAt });
}

function counting(db: Db) {
  const calls: string[] = [];
  const store = new Proxy(db, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver) as unknown;
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        calls.push(String(property));
        return (value as (...args: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return { store, calls };
}

describe("work item files at startup", () => {
  test("a local work item file is uploaded under the work item file prefix and reads back the same bytes", async () => {
    const configured = { on: false };
    const { db, s3, storage } = await setup(configured);
    const file = await addReport(db, storage, NOW);
    expect(existsSync(join(storage.root, file.id))).toBe(true);
    expect(await moveWorkItemFilesToObjects(db, storage, () => NOW)).toEqual({
      uploaded: 0,
      removed: 0,
    });

    configured.on = true;
    expect(await moveWorkItemFilesToObjects(db, storage, () => NOW)).toEqual({
      uploaded: 1,
      removed: 0,
    });
    const row = await getEvidenceObject(db, file.id);
    expect(row).toMatchObject({ sizeBytes: REPORT.length, storedAt: NOW });
    expect(row!.prefix.startsWith(`${WORK_ITEM_FILE_OBJECT_PREFIX}item-acme/${file.id}/`)).toBe(
      true,
    );
    expect(s3.writes).toEqual([`${row!.prefix}/0`, `${row!.prefix}/1`]);
    expect(await moveWorkItemFilesToObjects(db, storage, () => NOW)).toEqual({
      uploaded: 0,
      removed: 0,
    });
    expect(s3.writes).toHaveLength(2);

    rmSync(join(storage.root, file.id));
    expect((await readWorkItemFile(db, storage, file.id))!.bytes).toEqual(REPORT);
  });

  test("the sweep removes only old work item file objects that no file row names", async () => {
    const { db, s3, storage } = await setup({ on: true });
    const named = await addReport(db, storage, NOW - 25 * HOUR);
    const old = `${WORK_ITEM_FILE_OBJECT_PREFIX}item-acme/orphan-old`;
    const recent = `${WORK_ITEM_FILE_OBJECT_PREFIX}item-acme/orphan-recent`;
    const evidence = `paws/evidence/item-acme/${HEAD}/e2e%2Fcheckout/evidence-orphan`;
    await storeObject(db, s3, "orphan-old", old, NOW - 25 * HOUR);
    await storeObject(db, s3, "orphan-recent", recent, NOW - HOUR);
    await storeObject(db, s3, "evidence-orphan", evidence, NOW - 25 * HOUR);
    writeFileSync(join(storage.root, "local-orphan"), "kept");
    writeFileSync(join(storage.root, "orphan-old"), "kept");

    expect(await sweepWorkItemFileObjects(db, storage, NOW)).toBe(1);

    expect(await getEvidenceObject(db, "orphan-old")).toBeNull();
    expect(s3.objects.has(`${old}/0`)).toBe(false);
    expect(s3.objects.has(`${old}/1`)).toBe(false);
    expect(s3.deletes).toEqual([`${old}/0`, `${old}/1`]);
    expect(await getEvidenceObject(db, "orphan-recent")).not.toBeNull();
    expect(s3.objects.has(`${recent}/1`)).toBe(true);
    expect(await getEvidenceObject(db, "evidence-orphan")).not.toBeNull();
    expect(s3.objects.has(`${evidence}/1`)).toBe(true);
    expect((await readWorkItemFile(db, storage, named.id))!.bytes).toEqual(REPORT);
    expect(existsSync(join(storage.root, "local-orphan"))).toBe(true);
    expect(existsSync(join(storage.root, "orphan-old"))).toBe(true);
    expect(await sweepWorkItemFileObjects(db, storage, NOW)).toBe(0);
  });

  test("an object exactly a day old is kept", async () => {
    const { db, s3, storage } = await setup({ on: true });
    const prefix = `${WORK_ITEM_FILE_OBJECT_PREFIX}item-acme/orphan-day`;
    await storeObject(db, s3, "orphan-day", prefix, NOW - WORK_FILE_ORPHAN_AGE_MS);
    expect(await sweepWorkItemFileObjects(db, storage, NOW)).toBe(0);
    expect(await getEvidenceObject(db, "orphan-day")).not.toBeNull();
  });

  test("an object whose chunk can't be deleted keeps its row for the next start", async () => {
    const { db, s3, storage } = await setup({ on: true });
    const prefix = `${WORK_ITEM_FILE_OBJECT_PREFIX}item-acme/orphan-stuck`;
    await storeObject(db, s3, "orphan-stuck", prefix, NOW - 25 * HOUR);
    const failing = {
      ...s3,
      async delete() {
        throw new Error("acme delete failed");
      },
    };
    expect(await sweepWorkItemFileObjects(db, { ...storage, objects: () => failing }, NOW)).toBe(0);
    expect(await getEvidenceObject(db, "orphan-stuck")).not.toBeNull();
    expect(await sweepWorkItemFileObjects(db, storage, NOW)).toBe(1);
    expect(await getEvidenceObject(db, "orphan-stuck")).toBeNull();
  });

  test("without object storage the sweep removes nothing and reads nothing", async () => {
    const configured = { on: true };
    const { db, s3, storage } = await setup(configured);
    const prefix = `${WORK_ITEM_FILE_OBJECT_PREFIX}item-acme/orphan-old`;
    await storeObject(db, s3, "orphan-old", prefix, NOW - 25 * HOUR);
    configured.on = false;
    await addReport(db, storage, NOW);
    const { store, calls } = counting(db);

    expect(await sweepWorkItemFileObjects(store, storage, NOW)).toBe(0);
    expect(await moveWorkItemFilesToObjects(store, storage, () => NOW)).toEqual({
      uploaded: 0,
      removed: 0,
    });

    expect(calls).toEqual([]);
    expect(s3.deletes).toEqual([]);
    expect(await getEvidenceObject(db, "orphan-old")).not.toBeNull();
  });
});
