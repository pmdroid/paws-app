import { createHash } from "node:crypto";
import { ulid } from "../core";
import {
  deleteRunBundleSteps,
  discardStaleRunBundlesSteps,
  insertRunBundleSteps,
  reclaimableRunBundlesSteps,
  runBundleSteps,
  updateRunBundleSteps,
  type Db,
  type Q,
  type RunBundleAddress,
  type RunBundleRow,
} from "../db";
import { journalCaught } from "../journal";
import {
  openRunFileChunk,
  RunFileStorageError,
  S3_OBJECT_PREFIXES,
  sealRunFileChunk,
  type RunFileObjects,
} from "../run-files";
import {
  RUN_BUNDLE_CHUNK_BYTES,
  RUN_BUNDLE_MAX_BYTES,
  RunBundleChunkSchema,
  RunBundleFinishSchema,
} from "../runner-protocol";
import type { RunnerWork } from "../runner-work";

export const RUN_BUNDLE_RESERVATION_MS = 10 * 60 * 1000;

export class RunBundleRefusedError extends Error {}
export class RunBundleConflictError extends Error {}

export type RunBundleAccess = { runnerId: string; runId: string; token: string };
/** A ready bundle: everything a replacement needs to rebuild and publish it from its base. */
export type RunBundleReceipt = Omit<RunBundleRow, "status" | "storedBytes" | Sealed> & {
  [field in Sealed]: NonNullable<RunBundleRow[field]>;
};
type Sealed = "sha256" | "baseSha" | "candidateSha" | "readyAt";

function refused(): never {
  throw new RunBundleRefusedError("Run bundle request is refused");
}
function conflict(): never {
  throw new RunBundleConflictError("Run bundle conflicts with the stored bundle");
}
function unavailable(): never {
  throw new RunFileStorageError("Run bundle storage is unavailable");
}
const CHUNKS_AHEAD = 8;
const receiptOf = ({ status: _s, storedBytes: _b, ...receipt }: RunBundleRow) =>
  receipt as RunBundleReceipt;

/**
 * Git bundles of a run's candidate or checkpoint, uploaded in sealed chunks under the run grant.
 * A ready row is the immutable receipt: any process with the same database, objects and key can
 * read the bundle back from it.
 */
export function createRunBundles(options: {
  db: Db;
  work: RunnerWork;
  objects: RunFileObjects;
  key: Buffer;
  now?: () => number;
}) {
  const { db, work, objects, key } = options;
  if (key.length !== 32) throw new Error("Run bundle key is invalid.");
  const now = options.now ?? Date.now;
  const objectKey = (row: RunBundleRow, offset: number) =>
    `${S3_OBJECT_PREFIXES.runBundles}/${row.workspaceId}/${row.id}/${offset}`;
  // The bundle id and offset bind each sealed chunk to its place in exactly one bundle.
  const binding = (row: RunBundleRow, offset: number) => ({
    ...{ runId: row.id, generation: row.generation, offset, sha256: "" },
  });
  async function readChunk(row: RunBundleRow, offset: number) {
    try {
      const sealed = await objects.read(objectKey(row, offset));
      return openRunFileChunk(key, binding(row, offset), sealed);
    } catch (error) {
      journalCaught(error, "runner-bundles.read", null);
      unavailable();
    }
  }
  /** Reads ahead a few chunks so verifying a large bundle in object storage fits in a grant. */
  async function* chunks(row: RunBundleRow) {
    const digest = createHash("sha256");
    const ahead: Promise<() => Buffer>[] = [];
    for (let offset = 0; offset < row.storedBytes || ahead.length;) {
      while (offset < row.storedBytes && ahead.length < CHUNKS_AHEAD) {
        // Settled now, thrown when reached, so an abandoned read-ahead never goes unhandled.
        ahead.push(
          readChunk(row, offset).then(
            (bytes) => () => bytes,
            (error) => () => {
              throw error;
            },
          ),
        );
        offset += RUN_BUNDLE_CHUNK_BYTES;
      }
      const bytes = (await ahead.shift()!)();
      digest.update(bytes);
      yield bytes;
    }
    return digest.digest("hex");
  }

  function* rowForSteps(q: Q, access: RunBundleAccess, address: RunBundleAddress, create = false) {
    const { generation } = address;
    const { command } = yield* work.authorizeSteps(q, { ...access, generation });
    if (command.type !== "run") refused();
    const identity = yield* work.identitySteps(q, access.runnerId);
    if (identity.workspaceId !== command.workspaceId) refused();
    if (create) {
      const { owner, repo } = command.repository;
      yield* insertRunBundleSteps(q, {
        ...{ id: ulid(), workspaceId: command.workspaceId, repository: `${owner}/${repo}` },
        ...{ itemId: command.itemId, commandId: command.id },
        ...{ ...address, createdAt: now(), reservedAt: now() },
      });
    }
    const row = yield* runBundleSteps(q, address, true);
    if (!row || row.status === "discarded" || row.commandId !== command.id) refused();
    return row;
  }

  return {
    async upload(access: RunBundleAccess, raw: unknown) {
      const chunk = RunBundleChunkSchema.safeParse(raw).data ?? refused();
      const bytes = Buffer.from(chunk.data, "base64");
      const end = chunk.offset + bytes.length;
      if (
        !bytes.length ||
        bytes.length > RUN_BUNDLE_CHUNK_BYTES ||
        bytes.toString("base64") !== chunk.data ||
        createHash("sha256").update(bytes).digest("hex") !== chunk.sha256 ||
        chunk.offset % RUN_BUNDLE_CHUNK_BYTES !== 0 ||
        end > RUN_BUNDLE_MAX_BYTES
      )
        refused();
      const { generation, kind, sequence } = chunk;
      const address = { runId: access.runId, generation, kind, sequence };
      const duplicate = async (row: RunBundleRow) => {
        if (!(await readChunk(row, chunk.offset)).equals(bytes)) conflict();
        return { offset: end, duplicate: true };
      };
      const reserved = await db.transaction(function* (q) {
        const row = yield* rowForSteps(q, access, address, true);
        if (chunk.offset < row.storedBytes) return { row, stored: true };
        if (row.status !== "uploading") conflict();
        // A chunk reserved by an interrupted or concurrent write may be written again.
        if (row.storedBytes !== chunk.offset) refused();
        yield* updateRunBundleSteps(q, row.id, { sizeBytes: end, reservedAt: now() });
        return { row, stored: false };
      });
      if (reserved.stored) return duplicate(reserved.row);
      const sealed = sealRunFileChunk(key, binding(reserved.row, chunk.offset), bytes);
      try {
        await objects.write(objectKey(reserved.row, chunk.offset), sealed);
      } catch (error) {
        journalCaught(error, "runner-bundles.upload.write", null);
        unavailable();
      }
      // Re-authorize: a bundle discarded meanwhile keeps the write reserved for the prune.
      const raced = await db.transaction(function* (q) {
        const row = yield* rowForSteps(q, access, address);
        if (row.id !== reserved.row.id) refused();
        if (row.storedBytes >= end) return row;
        if (row.sizeBytes !== end || row.storedBytes !== chunk.offset) refused();
        yield* updateRunBundleSteps(q, row.id, { storedBytes: end });
        return null;
      });
      return raced ? duplicate(raced) : { offset: end, duplicate: false };
    },

    async finish(access: RunBundleAccess, raw: unknown): Promise<RunBundleReceipt> {
      const finish = RunBundleFinishSchema.safeParse(raw).data ?? refused();
      const { generation, kind, sequence, sizeBytes, ...sealed } = finish;
      const address = { runId: access.runId, generation, kind, sequence };
      const check = function* (q: Q) {
        const row = yield* rowForSteps(q, access, address);
        if (finish.outcome && finish.outcome.commandId !== row.commandId) refused();
        if (row.status === "ready") {
          const same = Object.entries({ sizeBytes, ...sealed }).every(([field, value]) =>
            Bun.deepEquals(row[field as keyof RunBundleRow] ?? null, value),
          );
          return same ? row : conflict();
        }
        if (row.storedBytes !== sizeBytes || row.sizeBytes !== row.storedBytes) refused();
        return row;
      };
      const initial = await db.transaction(check);
      if (initial.status === "ready") return receiptOf(initial);
      const read = chunks(initial);
      let next = await read.next();
      while (!next.done) next = await read.next();
      if (next.value !== finish.sha256) conflict();
      return db.transaction(function* (q) {
        const row = yield* check(q);
        if (row.status === "ready") return receiptOf(row);
        const ready = { ...sealed, status: "ready" as const, readyAt: now() };
        yield* updateRunBundleSteps(q, row.id, ready);
        return receiptOf({ ...row, ...ready });
      });
    },

    async receipt(id: string, workspaceId: string): Promise<RunBundleReceipt | null> {
      const row = await db.run((q) => runBundleSteps(q, { id }));
      return row?.status === "ready" && row.workspaceId === workspaceId ? receiptOf(row) : null;
    },

    async *read(receipt: Pick<RunBundleReceipt, "id" | "workspaceId">) {
      const row = await db.run((q) => runBundleSteps(q, { id: receipt.id }));
      if (row?.status !== "ready" || row.workspaceId !== receipt.workspaceId) refused();
      if ((yield* chunks(row)) !== row.sha256) unavailable();
    },

    /**
     * Discards stale bundles, then deletes the objects of discarded ones. A bundle that fails to
     * delete is journaled and left for the next prune; the rest are still reclaimed.
     */
    async prune(): Promise<number> {
      const at = now();
      const discarded = await db.transaction((q) => discardStaleRunBundlesSteps(q, at));
      const reclaimable = (after: string) =>
        db.run((q) => reclaimableRunBundlesSteps(q, at - RUN_BUNDLE_RESERVATION_MS, after));
      for (let after = "", batch; (batch = await reclaimable(after)).length;) {
        for (const row of batch) {
          after = row.id;
          try {
            for (let offset = 0; offset < row.sizeBytes; offset += RUN_BUNDLE_CHUNK_BYTES)
              await objects.delete(objectKey(row, offset));
            await db.run((q) => deleteRunBundleSteps(q, row.id));
          } catch (error) {
            journalCaught(error, "runner-bundles.prune", null);
          }
        }
      }
      return discarded;
    },
  };
}
export type RunBundles = ReturnType<typeof createRunBundles>;
