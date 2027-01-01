import { readFileSync, readdirSync, renameSync, rmSync, statSync, statfsSync } from "node:fs";
import { join } from "node:path";

const GIB = 1024 ** 3;
const POOL_FREE_SHARE = 0.2;
const ID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const DISK_FILE = /^([0-7][0-9A-HJKMNP-TV-Z]{25})-([1-9][0-9]{1,2})-([1-9][0-9]{0,2})\.qcow2$/;
const BASE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.raw$/;
export const ISSUE_VM_DISK_DIR = "/var/lib/paws-issue-vm-disks";
const BASE_DIR = "/var/lib/paws-issue-vm";
const BASE_RECORD = "/var/lib/paws-issue-vm/host/base.json";
const QEMU_IMG_PATH = "/usr/local/bin:/usr/bin:/bin";

export type IssueVmDiskHelper = (operation: string) => Promise<string>;

export type IssueVmPool = { sizeBytes: number; usedBytes: number };

export type IssueVmDisk = { id: string; sizeBytes: number; memoryBytes: number };

export type IssueVmDiskSize = { diskGb: number; memoryGb: number };

export type IssueVmClone =
  | { ok: true; path: string }
  | { ok: false; reason: "pool_full"; needBytes: number; freeBytes: number };

function wholeNumber(text: string | undefined): number {
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Not a byte count: ${text}`);
  return value;
}

function lines(output: string): string[][] {
  return output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map((line) => line.split(/\s+/));
}

export function issueVmDisks(helper: IssueVmDiskHelper) {
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };

  async function pool(): Promise<IssueVmPool> {
    const [row] = lines(await helper("pool"));
    if (row === undefined) throw new Error("The issue VM pool reported nothing.");
    return { sizeBytes: wholeNumber(row[0]), usedBytes: wholeNumber(row[1]) };
  }

  async function list(): Promise<IssueVmDisk[]> {
    return lines(await helper("list"))
      .filter(([id]) => id !== undefined && ID.test(id))
      .map(([id, size, memory]) => ({
        id: id!,
        sizeBytes: wholeNumber(size),
        memoryBytes: wholeNumber(memory ?? "0"),
      }));
  }

  const clone = (id: string, size: IssueVmDiskSize): Promise<IssueVmClone> =>
    serial(async () => {
      if (!ID.test(id)) throw new Error(`Not an issue VM id: ${id}`);
      const disks = await list();
      const create = async (): Promise<IssueVmClone> => ({
        ok: true,
        path: (await helper(`create-${id}-${size.diskGb}-${size.memoryGb}`)).trim(),
      });
      if (disks.some((disk) => disk.id === id)) return create();
      const { sizeBytes, usedBytes } = await pool();
      const usable = sizeBytes * (1 - POOL_FREE_SHARE);
      const committed = disks.reduce(
        (sum, disk) => sum + disk.sizeBytes + (disk.memoryBytes || size.memoryGb * GIB),
        0,
      );
      const needBytes = (size.diskGb + size.memoryGb) * GIB;
      const freeBytes = Math.max(0, Math.floor(usable - Math.max(committed, usedBytes)));
      if (needBytes > freeBytes) return { ok: false, reason: "pool_full", needBytes, freeBytes };
      return create();
    });

  const remove = (deleting: readonly string[]): Promise<string[]> =>
    serial(async () => {
      const wanted = new Set(deleting);
      const removed: string[] = [];
      for (const disk of await list()) {
        if (!wanted.has(disk.id)) continue;
        await helper(`delete-${disk.id}`);
        removed.push(disk.id);
      }
      return removed;
    });

  return { pool, list: () => serial(list), clone, remove };
}

export type IssueVmDisks = ReturnType<typeof issueVmDisks>;

/* Why: Each disk is a qcow2 overlay on the base image that `vm-host init` put in place, named
 * ID-DISK_GB-MEMORY_GB.qcow2 so the daemon lists sizes without opening a file that a running
 * VM's account owns. The overlay holds the base's path, so a base file is never moved or reused.
 */
export function fileIssueVmDiskHelper(
  options: {
    dir?: string;
    baseDir?: string;
    baseRecord?: string;
    qemuImg?: (argv: string[]) => Promise<void>;
    statfs?: (dir: string) => { blocks: number; bsize: number; bavail: number };
  } = {},
): IssueVmDiskHelper {
  const dir = options.dir ?? ISSUE_VM_DISK_DIR;
  const baseDir = options.baseDir ?? BASE_DIR;
  const baseRecord = options.baseRecord ?? BASE_RECORD;
  const qemuImg = options.qemuImg ?? runQemuImg;
  const statfs = options.statfs ?? statfsSync;
  const files = () =>
    readdirSync(dir)
      .map((name) => ({ name, match: DISK_FILE.exec(name) }))
      .filter((file) => file.match !== null)
      .map(({ name, match }) => ({
        path: join(dir, name),
        id: match![1]!,
        diskGb: Number(match![2]),
        memoryGb: Number(match![3]),
      }));
  const base = () => {
    const record = JSON.parse(readFileSync(baseRecord, "utf8")) as { image?: unknown };
    if (typeof record.image !== "string" || !BASE_NAME.test(record.image))
      throw new Error(`${baseRecord} names no base disk.`);
    return join(baseDir, record.image);
  };
  return async (operation) => {
    if (operation === "pool") {
      const fs = statfs(dir);
      return `${fs.blocks * fs.bsize} ${(fs.blocks - fs.bavail) * fs.bsize}\n`;
    }
    if (operation === "list")
      return files()
        .map((disk) => `${disk.id} ${disk.diskGb * GIB} ${disk.memoryGb * GIB}\n`)
        .join("");
    const create = /^create-([0-9A-Z]{26})-([0-9]+)-([0-9]+)$/.exec(operation);
    if (create) {
      const gb = Number(create[2]);
      const name = `${create[1]}-${create[2]}-${create[3]}.qcow2`;
      if (!DISK_FILE.test(name) || gb < 10 || gb > 500 || Number(create[3]) > 128)
        throw new Error(`Bad create: ${operation}`);
      const found = files().find((disk) => disk.id === create[1]);
      if (found) return `${found.path}\n`;
      const backing = base();
      if (statSync(backing).size > gb * GIB)
        throw new Error(`The base disk is larger than ${gb} GB.`);
      const partial = join(dir, `.${name}.part`);
      rmSync(partial, { force: true });
      try {
        await qemuImg([
          "create",
          "-q",
          "-f",
          "qcow2",
          "-F",
          "raw",
          "-b",
          backing,
          partial,
          `${gb}G`,
        ]);
        renameSync(partial, join(dir, name));
      } finally {
        rmSync(partial, { force: true });
      }
      return `${join(dir, name)}\n`;
    }
    const remove = /^delete-([0-7][0-9A-HJKMNP-TV-Z]{25})$/.exec(operation);
    if (remove) {
      for (const disk of files()) if (disk.id === remove[1]) rmSync(disk.path, { force: true });
      return "";
    }
    throw new Error(`Unknown operation: ${operation}`);
  };
}

async function runQemuImg(argv: string[]): Promise<void> {
  const command = Bun.which("qemu-img", { PATH: QEMU_IMG_PATH });
  if (command === null) throw new Error("qemu-img is missing: install qemu-utils.");
  const child = Bun.spawn([command, ...argv], {
    env: { PATH: QEMU_IMG_PATH, LC_ALL: "C" },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  const [code, stderr] = await Promise.all([
    child.exited,
    new Response(child.stderr as ReadableStream).text(),
  ]);
  if (code !== 0) throw new Error(`qemu-img ${argv[0]} failed: ${stderr.trim() || code}`);
}

export function createFakeIssueVmDiskHelper(input: { poolBytes: number; baseBytes: number }) {
  const volumes = new Map<string, { sizeBytes: number; memoryBytes: number }>();
  const calls: string[] = [];
  const helper: IssueVmDiskHelper = async (operation) => {
    calls.push(operation);
    await Promise.resolve();
    if (operation === "pool") {
      const used = [...volumes.values()].reduce((sum, disk) => sum + disk.sizeBytes / 10, 0);
      return `${input.poolBytes} ${Math.floor(used)}\n`;
    }
    if (operation === "list")
      return [
        `  base ${input.baseBytes} 0\n`,
        ...[...volumes].map(([id, disk]) => `  ${id} ${disk.sizeBytes} ${disk.memoryBytes}\n`),
      ].join("");
    const create = /^create-([0-9A-Z]{26})-([0-9]+)-([0-9]+)$/.exec(operation);
    if (create) {
      volumes.set(create[1]!, {
        sizeBytes: Math.max(input.baseBytes, Number(create[2]) * GIB),
        memoryBytes: Number(create[3]) * GIB,
      });
      return `${ISSUE_VM_DISK_DIR}/${create[1]}-${create[2]}-${create[3]}.qcow2\n`;
    }
    const remove = /^delete-([0-9A-Z]{26})$/.exec(operation);
    if (remove) {
      volumes.delete(remove[1]!);
      return "";
    }
    throw new Error(`Unknown operation: ${operation}`);
  };
  return { helper, calls, volumes };
}
