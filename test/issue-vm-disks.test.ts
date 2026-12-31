import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { deletingHostIssueVmIdsSteps, type Db, type IssueVmState } from "../src/db";
import { recordIssueVmSteps, setIssueVmStateSteps } from "../src/issue-vm";
import {
  createFakeIssueVmDiskHelper,
  fileIssueVmDiskHelper,
  issueVmDisks,
} from "../src/runner-daemon";
import { withoutForeignKeys } from "./pglite-fixtures";
import { tempStore } from "./pglite";

const GIB = 1024 ** 3;
const HOST = "01JRRNNER0000000000000000A";
const OTHER = "01JRRNNER0000000000000000B";
const A = "01JVM00000000000000000000A";
const B = "01JVM00000000000000000000B";
const C = "01JVM00000000000000000000C";
const D = "01JVM00000000000000000000D";
const SIZE = { diskGb: 30, memoryGb: 4 };

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

test("a clone is a disk sized to the VM disk with its memory, listed by id", async () => {
  const fake = createFakeIssueVmDiskHelper({ poolBytes: 500 * GIB, baseBytes: 8 * GIB });
  const disks = issueVmDisks(fake.helper);
  expect(await disks.clone(A, SIZE)).toEqual({
    ok: true,
    path: `/var/lib/paws-issue-vm-disks/${A}-30-4.qcow2`,
  });
  expect(fake.calls.filter((call) => call.startsWith("create-"))).toEqual([`create-${A}-30-4`]);
  expect(await disks.list()).toEqual([{ id: A, sizeBytes: 30 * GIB, memoryBytes: 4 * GIB }]);
  await expect(disks.clone("base", SIZE)).rejects.toThrow("Not an issue VM id");
});

test("a filesystem that would pass 80% with the new disk and its memory snapshot refuses it", async () => {
  const fake = createFakeIssueVmDiskHelper({ poolBytes: 80 * GIB, baseBytes: 8 * GIB });
  const disks = issueVmDisks(fake.helper);
  expect(await disks.clone(A, SIZE)).toMatchObject({ ok: true });
  expect(await disks.clone(B, SIZE)).toEqual({
    ok: false,
    reason: "pool_full",
    needBytes: 34 * GIB,
    freeBytes: 30 * GIB,
  });
  expect(await disks.clone(B, { diskGb: 10, memoryGb: 4 })).toMatchObject({ ok: true });
  expect(await disks.pool()).toEqual({ sizeBytes: 80 * GIB, usedBytes: 4 * GIB });
});

test("a filesystem that is already near full refuses new disks", async () => {
  const disks = issueVmDisks(async (operation) =>
    operation === "pool" ? `${100 * GIB} ${79 * GIB}\n` : "  base 8589934592 0\n",
  );
  expect(await disks.clone(A, { diskGb: 10, memoryGb: 1 })).toMatchObject({
    ok: false,
    reason: "pool_full",
    freeBytes: 1 * GIB,
  });
});

test("concurrent clones are checked one at a time against the pool", async () => {
  const fake = createFakeIssueVmDiskHelper({ poolBytes: 80 * GIB, baseBytes: 8 * GIB });
  const disks = issueVmDisks(fake.helper);
  const results = await Promise.all([disks.clone(A, SIZE), disks.clone(B, SIZE)]);
  expect(results.map((result) => result.ok)).toEqual([true, false]);
  expect([...fake.volumes.keys()]).toEqual([A]);
});

test("each existing disk counts its own memory snapshot, not the next VM's", async () => {
  const fake = createFakeIssueVmDiskHelper({ poolBytes: 100 * GIB, baseBytes: 8 * GIB });
  const disks = issueVmDisks(fake.helper);
  expect(await disks.clone(A, { diskGb: 30, memoryGb: 32 })).toMatchObject({ ok: true });
  expect(await disks.clone(B, { diskGb: 30, memoryGb: 1 })).toMatchObject({
    ok: false,
    freeBytes: 18 * GIB,
  });
});

async function store(): Promise<Db> {
  const { db, close } = await tempStore();
  cleanups.push(close);
  await withoutForeignKeys(db);
  return db;
}

async function vm(db: Db, id: string, state: IssueVmState, hostRunnerId = HOST) {
  await db.run((q) =>
    recordIssueVmSteps(q, {
      id,
      workspaceId: "acme",
      itemId: `item-${id}`,
      memberUserId: "ada",
      provider: "host",
      hostRunnerId,
      now: 1,
    }),
  );
  if (state !== "creating") await db.run((q) => setIssueVmStateSteps(q, { id, state, now: 2 }));
}

test("only disks whose issue VM row on this host is deleting are removed", async () => {
  const db = await store();
  await vm(db, A, "deleting");
  await vm(db, B, "awake");
  await vm(db, C, "deleting", OTHER);
  const deleting = await db.run((q) => deletingHostIssueVmIdsSteps(q, HOST));
  expect(deleting).toEqual([A]);

  const fake = createFakeIssueVmDiskHelper({ poolBytes: 500 * GIB, baseBytes: 8 * GIB });
  const disks = issueVmDisks(fake.helper);
  for (const id of [A, B, C, D]) await disks.clone(id, SIZE);
  expect(await disks.remove([...deleting, "base"])).toEqual([A]);
  expect([...fake.volumes.keys()].sort()).toEqual([B, C, D]);
  expect(fake.calls.filter((call) => call.startsWith("delete-"))).toEqual([`delete-${A}`]);
});

test("cloning an existing disk asks the helper again without a second quota check", async () => {
  const fake = createFakeIssueVmDiskHelper({ poolBytes: 50 * GIB, baseBytes: 8 * GIB });
  const disks = issueVmDisks(fake.helper);
  expect(await disks.clone(A, SIZE)).toMatchObject({ ok: true });
  expect(await disks.clone(A, SIZE)).toMatchObject({ ok: true });
  expect(fake.calls.filter((call) => call.startsWith("create-"))).toHaveLength(2);
});

function diskFolder(options: { baseBytes?: number; totalBytes?: number; usedBytes?: number } = {}) {
  const root = mkdtempSync(join(tmpdir(), "issue-vm-disks-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "disks");
  const baseDir = join(root, "base");
  const baseRecord = join(baseDir, "host/base.json");
  mkdirSync(dir);
  mkdirSync(join(baseDir, "host"), { recursive: true });
  const base = join(baseDir, "paws-issue-vm-20261017-runner-1.2.3-amd64.raw");
  writeFileSync(base, "");
  truncateSync(base, options.baseBytes ?? 8 * GIB);
  writeFileSync(baseRecord, JSON.stringify({ image: basename(base), runner: "1.2.3" }));
  const ran: string[][] = [];
  let fail = false;
  const helper = fileIssueVmDiskHelper({
    dir,
    baseDir,
    baseRecord,
    qemuImg: async (argv) => {
      ran.push(argv);
      writeFileSync(argv.at(-2)!, "QFI\xfb");
      if (fail) throw new Error("qemu-img create failed: no space");
    },
    statfs: () => ({
      blocks: (options.totalBytes ?? 500 * GIB) / 4096,
      bsize: 4096,
      bavail: ((options.totalBytes ?? 500 * GIB) - (options.usedBytes ?? 0)) / 4096,
    }),
  });
  return { dir, base, baseRecord, helper, ran, failNext: () => (fail = true) };
}

test("a disk is a qcow2 overlay on the current base, named with its disk and memory size", async () => {
  const folder = diskFolder();
  const disks = issueVmDisks(folder.helper);
  const path = join(folder.dir, `${A}-30-4.qcow2`);
  expect(await disks.clone(A, SIZE)).toEqual({ ok: true, path });
  expect(folder.ran).toEqual([
    [
      "create",
      "-q",
      "-f",
      "qcow2",
      "-F",
      "raw",
      "-b",
      folder.base,
      join(folder.dir, `.${A}-30-4.qcow2.part`),
      "30G",
    ],
  ]);
  for (const stray of [`.${B}-30-4.qcow2.part`, `${B}.qcow2`, `${B}-30-4.raw`, "notes"])
    writeFileSync(join(folder.dir, stray), "");
  expect(await disks.list()).toEqual([{ id: A, sizeBytes: 30 * GIB, memoryBytes: 4 * GIB }]);
  expect(readdirSync(folder.dir)).not.toContain(`.${A}-30-4.qcow2.part`);
  expect(await disks.clone(A, { diskGb: 40, memoryGb: 8 })).toEqual({ ok: true, path });
  expect(folder.ran).toHaveLength(1);
});

test("the folder's filesystem less 20% limits new disks, counting each disk's memory size", async () => {
  const folder = diskFolder({ totalBytes: 80 * GIB, usedBytes: 4 * GIB });
  const disks = issueVmDisks(folder.helper);
  expect(await disks.pool()).toEqual({ sizeBytes: 80 * GIB, usedBytes: 4 * GIB });
  expect(await disks.clone(A, SIZE)).toMatchObject({ ok: true });
  expect(await disks.clone(B, SIZE)).toEqual({
    ok: false,
    reason: "pool_full",
    needBytes: 34 * GIB,
    freeBytes: 30 * GIB,
  });
  expect(await disks.clone(B, { diskGb: 10, memoryGb: 20 })).toMatchObject({ ok: true });
  // Why: The filesystem lists files in any order.
  expect((await disks.list()).sort((a, b) => a.id.localeCompare(b.id))).toEqual([
    { id: A, sizeBytes: 30 * GIB, memoryBytes: 4 * GIB },
    { id: B, sizeBytes: 10 * GIB, memoryBytes: 20 * GIB },
  ]);
  const full = diskFolder({ totalBytes: 100 * GIB, usedBytes: 79 * GIB });
  expect(await issueVmDisks(full.helper).clone(A, { diskGb: 10, memoryGb: 1 })).toMatchObject({
    ok: false,
    freeBytes: 1 * GIB,
  });
  expect(full.ran).toEqual([]);
});

test("deleting removes only the named VM's file and keeps the base disk", async () => {
  const folder = diskFolder();
  const disks = issueVmDisks(folder.helper);
  for (const id of [A, B]) await disks.clone(id, SIZE);
  expect(await disks.remove([A, "base", C])).toEqual([A]);
  expect(readdirSync(folder.dir)).toEqual([`${B}-30-4.qcow2`]);
  expect(existsSync(folder.base)).toBe(true);
});

test("a failed qemu-img, a base larger than the disk or no base record leaves no disk behind", async () => {
  const folder = diskFolder();
  const disks = issueVmDisks(folder.helper);
  folder.failNext();
  await expect(disks.clone(A, SIZE)).rejects.toThrow("no space");
  expect(readdirSync(folder.dir)).toEqual([]);
  const large = diskFolder({ baseBytes: 40 * GIB });
  await expect(issueVmDisks(large.helper).clone(A, SIZE)).rejects.toThrow(
    "The base disk is larger than 30 GB",
  );
  expect(large.ran).toEqual([]);
  writeFileSync(large.baseRecord, JSON.stringify({ image: "../etc/shadow" }));
  await expect(large.helper(`create-${A}-40-4`)).rejects.toThrow("names no base disk");
  for (const bad of [
    `create-${A}-9-4`,
    `create-${A}-501-4`,
    `create-${A}-30-129`,
    `create-${A}-30-0`,
  ])
    await expect(large.helper(bad)).rejects.toThrow("Bad create");
  await expect(large.helper("delete-base")).rejects.toThrow("Unknown operation");
  expect(readdirSync(large.dir)).toEqual([]);
});
