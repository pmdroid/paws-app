import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import {
  listRetroArtifactRowsSteps,
  recordRetroArtifactSteps,
  retroArtifactSteps,
  type Db,
  type RetroArtifactKind,
  type RetroArtifactRead,
  type RetroArtifactRecord,
} from "../db";
import { journalCaught } from "../journal";
import { missingRunFileObject, RUN_FILE_CHUNK_BYTES, type RunFileObjects } from "../run-files";

export type RetroArtifactObjects = {
  write(fileName: string, bytes: Uint8Array): Promise<void>;
  read(fileName: string, sizeBytes: number): Promise<Uint8Array>;
  present(fileName: string, sizeBytes: number): Promise<boolean>;
};

export class RetroArtifactConflictError extends Error {}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export function createLocalRetroArtifactObjects(root: string): RetroArtifactObjects {
  if (!isAbsolute(root)) throw new Error("Retro artifact directory must be absolute");
  return {
    async write(fileName, bytes) {
      mkdirSync(root, { recursive: true, mode: 0o700 });
      chmodSync(root, 0o700);
      const partial = join(root, `.${fileName}.${randomUUID()}.part`);
      let fd: number | undefined;
      try {
        fd = openSync(
          partial,
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
          0o600,
        );
        let offset = 0;
        while (offset < bytes.byteLength) {
          const written = writeSync(fd, bytes, offset, bytes.byteLength - offset);
          if (written <= 0) throw new Error("Retro artifact write did not advance");
          offset += written;
        }
        fsyncSync(fd);
        closeSync(fd);
        fd = undefined;
        renameSync(partial, join(root, fileName));
      } finally {
        if (fd !== undefined) closeSync(fd);
        rmSync(partial, { force: true });
      }
    },
    async read(fileName) {
      return new Uint8Array(readFileSync(join(root, fileName)));
    },
    async present(fileName) {
      return existsSync(join(root, fileName));
    },
  };
}

export function createSharedRetroArtifactObjects(objects: RunFileObjects): RetroArtifactObjects {
  const pieces = (sizeBytes: number) => Math.max(1, Math.ceil(sizeBytes / RUN_FILE_CHUNK_BYTES));
  const piece = (fileName: string, index: number) => `retros/${fileName}/${index}`;
  return {
    async write(fileName, bytes) {
      for (let index = 0; index < pieces(bytes.byteLength); index++)
        await objects.write(
          piece(fileName, index),
          bytes.subarray(index * RUN_FILE_CHUNK_BYTES, (index + 1) * RUN_FILE_CHUNK_BYTES),
        );
    },
    async read(fileName, sizeBytes) {
      const parts: Uint8Array[] = [];
      for (let index = 0; index < pieces(sizeBytes); index++)
        parts.push(await objects.read(piece(fileName, index)));
      return Buffer.concat(parts);
    },
    async present(fileName, sizeBytes) {
      try {
        await objects.read(piece(fileName, pieces(sizeBytes) - 1));
        return true;
      } catch (error) {
        if (!missingRunFileObject(error)) journalCaught(error, "retros.artifacts.present", null);
        return false;
      }
    },
  };
}

type ArtifactWrite = { retroId: string; kind: RetroArtifactKind; bytes: Uint8Array; now: number };

export function createRetroArtifacts(options: { store: Db; objects: RetroArtifactObjects }) {
  const { store, objects } = options;
  async function readRecord(artifact: RetroArtifactRecord): Promise<RetroArtifactRead> {
    let bytes: Uint8Array;
    try {
      bytes = await objects.read(artifact.fileName, artifact.sizeBytes);
    } catch (error) {
      if (missingRunFileObject(error)) return { ok: false, reason: "missing_artifact" };
      journalCaught(error, "retros.artifacts.read", null);
      return { ok: false, reason: "unreadable" };
    }
    if (bytes.byteLength !== artifact.sizeBytes || sha256(bytes) !== artifact.sha256)
      return { ok: false, reason: "hash_mismatch" };
    return { ok: true, bytes, artifact };
  }

  return {
    async write(input: ArtifactWrite): Promise<RetroArtifactRecord> {
      const digest = sha256(input.bytes);
      const conflict = () =>
        new RetroArtifactConflictError(
          `Retro ${input.retroId} already has a different ${input.kind}`,
        );
      const existing = await store.run((q) => retroArtifactSteps(q, input.retroId, input.kind));
      if (existing !== null) {
        if (existing.sha256 !== digest) throw conflict();
        if ((await readRecord(existing)).ok) return existing;
        await objects.write(existing.fileName, input.bytes);
        const restored = await readRecord(existing);
        if (!restored.ok)
          throw new Error(
            `Retro ${input.retroId} ${input.kind} could not be restored: ${restored.reason}`,
          );
        return existing;
      }
      const fileName = `${input.retroId}.${input.kind}.${digest}`;
      await objects.write(fileName, input.bytes);
      const recorded = await store.run((q) =>
        recordRetroArtifactSteps(q, {
          retroId: input.retroId,
          kind: input.kind,
          sha256: digest,
          sizeBytes: input.bytes.byteLength,
          fileName,
          createdAt: input.now,
        }),
      );
      if (recorded.sha256 !== digest) throw conflict();
      return recorded;
    },
    async read(retroId: string, kind: RetroArtifactKind): Promise<RetroArtifactRead> {
      const artifact = await store.run((q) => retroArtifactSteps(q, retroId, kind));
      if (artifact === null) return { ok: false, reason: "unrecorded" };
      return readRecord(artifact);
    },
    async state(retroId: string, kind: RetroArtifactKind) {
      const artifact = await store.run((q) => retroArtifactSteps(q, retroId, kind));
      if (artifact === null) return "none" as const;
      return (await objects.present(artifact.fileName, artifact.sizeBytes))
        ? ("stored" as const)
        : ("unavailable" as const);
    },
  };
}

export type RetroArtifacts = ReturnType<typeof createRetroArtifacts>;

export type RetroArtifactBackfill = {
  copied: string[];
  alreadyShared: string[];
  missing: string[];
  corrupt: string[];
  unreadable: string[];
  failed: string[];
};

export async function backfillRetroArtifacts(options: {
  store: Db;
  root: string;
  objects: RunFileObjects;
}): Promise<RetroArtifactBackfill> {
  const shared = createSharedRetroArtifactObjects(options.objects);
  const local = createLocalRetroArtifactObjects(options.root);
  const matches = (bytes: Uint8Array, row: { sizeBytes: number; sha256: string }) =>
    bytes.byteLength === row.sizeBytes && sha256(bytes) === row.sha256;
  const report: RetroArtifactBackfill = {
    copied: [],
    alreadyShared: [],
    missing: [],
    corrupt: [],
    unreadable: [],
    failed: [],
  };
  const sharedCopy = async (row: { fileName: string; sizeBytes: number; sha256: string }) => {
    try {
      return matches(await shared.read(row.fileName, row.sizeBytes), row) ? "same" : "differs";
    } catch (error) {
      if (missingRunFileObject(error)) return "none";
      journalCaught(error, "retros.backfillRetroArtifacts.shared", null);
      return "unread";
    }
  };
  for (const row of await options.store.run(listRetroArtifactRowsSteps)) {
    const id = `${row.retroId}/${row.kind}`;
    const copy = await sharedCopy(row);
    if (copy === "same") {
      report.alreadyShared.push(id);
      continue;
    }
    let original: Uint8Array;
    try {
      original = await local.read(row.fileName, row.sizeBytes);
    } catch (error) {
      if (missingRunFileObject(error))
        ({ none: report.missing, differs: report.corrupt, unread: report.failed })[copy].push(id);
      else {
        journalCaught(error, "retros.backfillRetroArtifacts.local", null);
        report.unreadable.push(id);
      }
      continue;
    }
    if (!matches(original, row)) {
      report.corrupt.push(id);
      continue;
    }
    try {
      await shared.write(row.fileName, original);
      const written = await shared.read(row.fileName, row.sizeBytes);
      if (!matches(written, row))
        throw new Error(`Retro ${id} did not read back from shared storage as written`);
    } catch (error) {
      journalCaught(error, "retros.backfillRetroArtifacts.copy", null);
      report.failed.push(id);
      continue;
    }
    report.copied.push(id);
  }
  return report;
}

export function createFakeRetroArtifactObjects() {
  const objects = new Map<string, Uint8Array>();
  const writes: string[] = [];
  return {
    objects,
    writes,
    async write(fileName: string, bytes: Uint8Array) {
      writes.push(fileName);
      objects.set(fileName, new Uint8Array(bytes));
    },
    async read(fileName: string) {
      const bytes = objects.get(fileName);
      if (!bytes) throw Object.assign(new Error("Retro artifact missing"), { code: "ENOENT" });
      return new Uint8Array(bytes);
    },
    async present(fileName: string) {
      return objects.has(fileName);
    },
  } satisfies RetroArtifactObjects & { objects: Map<string, Uint8Array>; writes: string[] };
}

export function createFakeRetroArtifacts(store: Db) {
  const objects = createFakeRetroArtifactObjects();
  return Object.assign(createRetroArtifacts({ store, objects }), { objects });
}
