import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  closeoutTasksOfItemSteps,
  getCloseoutEvidenceObjectSteps,
  insertCloseoutEvidenceObjectSteps,
  listCloseoutEvidenceObjectsSteps,
  saveCloseoutEvidenceObjectSteps,
  type CloseoutEvidenceObject,
  type Db,
} from "../db";
import { journalCaught } from "../journal";
import { missingRunFileObject, S3_OBJECT_PREFIXES, type RunFileObjects } from "../run-files";
import {
  readChunks,
  removeEvidenceChunks,
  writeEvidenceChunks,
  type EvidenceStorage,
} from "./objects";

export function closeoutTaskDirectory(taskId: string): string {
  return taskId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 200);
}

function safeTask(task: string): boolean {
  return /^[A-Za-z0-9._-]+$/.test(task) && task !== "." && task !== "..";
}

function safePath(path: string): boolean {
  return path
    .split("/")
    .every((part) => part !== "" && part !== "." && part !== ".." && !/[\\\0]/.test(part));
}

async function* files(root: string, relative: string[] = []): AsyncGenerator<string[]> {
  let entries;
  try {
    entries = await readdir(join(root, ...relative), { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name.endsWith(".lock")) continue;
    if (entry.isDirectory()) yield* files(root, [...relative, entry.name]);
    else if (entry.isFile()) yield [...relative, entry.name];
  }
}

async function sha256Of(source: AsyncIterable<Uint8Array>): Promise<string> {
  const hash = createHash("sha256");
  for await (const bytes of source) hash.update(bytes);
  return hash.digest("hex");
}

const PUBLISH_CONCURRENCY = 4;

async function* listed(paths: readonly string[]): AsyncGenerator<string[]> {
  for (const path of new Set(paths)) yield path.split("/");
}

export async function publishCloseoutEvidence(
  store: Db,
  storage: EvidenceStorage,
  taskId: string,
  options: { now?: () => number; keepStored?: boolean; paths?: readonly string[] } = {},
): Promise<number> {
  const now = options.now ?? Date.now;
  const objects = storage.objects?.();
  const task = closeoutTaskDirectory(taskId);
  if (!objects || !safeTask(task)) return 0;
  const directory = join(storage.root, task);
  const publishFile = async (parts: string[]): Promise<boolean> => {
    const path = parts.join("/");
    if (!safePath(path)) return false;
    const file = Bun.file(join(directory, ...parts));
    const info = await stat(join(directory, ...parts)).catch((error: unknown) => {
      if (options.paths && (error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    });
    if (info === null || !info.isFile()) return false;
    const modifiedAt = Math.floor(info.mtimeMs);
    const previous = await store.run((q) => getCloseoutEvidenceObjectSteps(q, task, path));
    if (previous && options.keepStored) return false;
    if (previous?.sizeBytes === info.size && previous.modifiedAt === modifiedAt) return false;
    if (previous?.sha256 === (await sha256Of(file.stream()))) {
      await store.run((q) => saveCloseoutEvidenceObjectSteps(q, { ...previous, modifiedAt }));
      return false;
    }
    const prefix = [S3_OBJECT_PREFIXES.closeoutEvidence, task, ...parts, randomUUID()].join("/");
    const hash = createHash("sha256");
    async function* hashed() {
      for await (const bytes of file.stream()) {
        hash.update(bytes);
        yield bytes;
      }
    }
    const sizeBytes = await writeEvidenceChunks(objects, prefix, hashed());
    const row = {
      task,
      path,
      prefix,
      sizeBytes,
      sha256: hash.digest("hex"),
      modifiedAt,
      storedAt: now(),
    };
    if (options.keepStored) {
      if (!(await store.run((q) => insertCloseoutEvidenceObjectSteps(q, row)))) {
        await removeEvidenceChunks(objects, prefix, sizeBytes);
        return false;
      }
      return true;
    }
    // Another instance may have stored the file since `previous` was read.
    const replaced = await store.transaction(function* (q) {
      if (yield* insertCloseoutEvidenceObjectSteps(q, row)) return null;
      const current = yield* getCloseoutEvidenceObjectSteps(q, task, path, true);
      yield* saveCloseoutEvidenceObjectSteps(q, row);
      return current;
    });
    if (replaced) await removeEvidenceChunks(objects, replaced.prefix, replaced.sizeBytes);
    return true;
  };
  const pending = options.paths ? listed(options.paths) : files(directory);
  let published = 0;
  const worker = async () => {
    for (let next = await pending.next(); !next.done; next = await pending.next())
      if (await publishFile(next.value)) published++;
  };
  const workers = await Promise.allSettled(
    Array.from({ length: PUBLISH_CONCURRENCY }, () =>
      worker().catch(async (error: unknown) => {
        await pending.return(undefined);
        throw error;
      }),
    ),
  );
  const failed = workers.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
  return published;
}

export async function hydrateCloseoutEvidence(
  store: Db,
  storage: EvidenceStorage,
  taskIds: readonly string[],
  options: { strict?: boolean } = {},
): Promise<number> {
  const objects = storage.objects?.();
  if (!objects) return 0;
  const tasks = taskIds.map(closeoutTaskDirectory).filter(safeTask);
  let restored = 0;
  let unrestored: { error: unknown } | null = null;
  for (const row of await store.run((q) => listCloseoutEvidenceObjectsSteps(q, tasks))) {
    if (!safeTask(row.task) || !safePath(row.path)) continue;
    const target = join(storage.root, row.task, ...row.path.split("/"));
    const local = await lstat(target).catch(() => null);
    if (local?.isFile() && local.size === row.sizeBytes) {
      if (Math.floor(local.mtimeMs) === row.modifiedAt) continue;
      if ((await sha256Of(Bun.file(target).stream()).catch(() => null)) === row.sha256) continue;
    }
    try {
      await restoreCloseoutFile(objects, row, target).catch(async (error: unknown) => {
        const current = await store.run((q) =>
          getCloseoutEvidenceObjectSteps(q, row.task, row.path),
        );
        if (current === null || current.prefix === row.prefix) throw error;
        await restoreCloseoutFile(objects, current, target);
      });
      restored++;
    } catch (error) {
      journalCaught(error, "evidence.hydrateCloseoutEvidence", null);
      unrestored ??= { error };
    }
  }
  if (options.strict && unrestored !== null) throw unrestored.error;
  return restored;
}

async function restoreCloseoutFile(
  objects: RunFileObjects,
  row: CloseoutEvidenceObject,
  target: string,
): Promise<void> {
  const temporary = join(dirname(target), `.${basename(target)}.${randomUUID()}.tmp`);
  try {
    const parts: Uint8Array[] = [];
    const hash = createHash("sha256");
    for await (const bytes of readChunks(objects, row, 0, row.sizeBytes - 1)) {
      hash.update(bytes);
      parts.push(bytes);
    }
    if (hash.digest("hex") !== row.sha256)
      throw new Error("Closeout evidence object failed its integrity check");
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(temporary, Buffer.concat(parts), { flag: "wx", mode: 0o600 });
    await utimes(temporary, row.modifiedAt / 1000, row.modifiedAt / 1000);
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function hydrateItemCloseoutEvidence(
  db: Db,
  storage: EvidenceStorage,
  ref: string,
  sessionIds?: readonly string[],
): Promise<number> {
  const tasks = await db.run((q) => closeoutTasksOfItemSteps(q, ref, sessionIds));
  return hydrateCloseoutEvidence(db, storage, tasks);
}

export function closeoutEvidenceItemOf(request: Request): string | null {
  const url = new URL(request.url);
  if (url.pathname === "/api/closeout-artifact") return url.searchParams.get("item") || null;
  const match = /^\/api\/issues\/([^/]+)/.exec(url.pathname);
  if (match === null) return null;
  try {
    return decodeURIComponent(match[1]!);
  } catch {
    return null;
  }
}

export async function uploadLocalCloseoutEvidence(
  db: Db,
  storage: EvidenceStorage,
): Promise<number> {
  if (!storage.objects?.()) return 0;
  let uploaded = 0;
  let entries;
  try {
    entries = await readdir(storage.root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !safeTask(entry.name)) continue;
    try {
      uploaded += await publishCloseoutEvidence(db, storage, entry.name, {
        keepStored: true,
      });
    } catch (error) {
      journalCaught(error, "evidence.uploadLocalCloseoutEvidence", null);
    }
  }
  return uploaded;
}

type EvidenceRecordObjects = {
  list(): Promise<string[]>;
  read(path: string): Promise<string | null>;
  write(path: string, body: string): Promise<void>;
};

export function closeoutRecordObjects(
  db: Db,
  storage: EvidenceStorage,
  now: () => number = Date.now,
): (root: string) => EvidenceRecordObjects | null {
  return (root) => {
    const task = basename(root);
    if (resolve(dirname(root)) !== resolve(storage.root) || !safeTask(task)) return null;
    const objects = storage.objects?.();
    if (!objects) return null;
    const record = (path: string) =>
      path.startsWith("evidence/") && path.endsWith(".json") && safePath(path);
    return {
      async list() {
        const rows = await db.run((q) => listCloseoutEvidenceObjectsSteps(q, [task]));
        return rows.map((row) => row.path).filter(record);
      },
      async read(path) {
        const row = await db.run((q) => getCloseoutEvidenceObjectSteps(q, task, path));
        if (row === null) return null;
        const parts: Uint8Array[] = [];
        try {
          for await (const bytes of readChunks(objects, row, 0, row.sizeBytes - 1))
            parts.push(bytes);
        } catch (error) {
          if (missingRunFileObject(error)) return null;
          throw error;
        }
        const body = Buffer.concat(parts);
        if (createHash("sha256").update(body).digest("hex") !== row.sha256)
          throw new Error("Closeout evidence object failed its integrity check");
        return body.toString("utf8");
      },
      async write(path, body) {
        if (!record(path)) throw new Error("evidence path is invalid");
        if (await db.run((q) => getCloseoutEvidenceObjectSteps(q, task, path)))
          throw new Error(`evidence file already exists: ${basename(path)}`);
        const bytes = Buffer.from(body, "utf8");
        const prefix = [S3_OBJECT_PREFIXES.closeoutEvidence, task, path].join("/");
        const sizeBytes = await writeEvidenceChunks(objects, prefix, [bytes]);
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        const at = now();
        const row = { task, path, prefix, sizeBytes, sha256, modifiedAt: at, storedAt: at };
        if (!(await db.run((q) => insertCloseoutEvidenceObjectSteps(q, row))))
          throw new Error(`evidence file already exists: ${basename(path)}`);
      },
    };
  };
}
