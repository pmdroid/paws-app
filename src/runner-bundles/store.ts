import { createHash } from "node:crypto";
import { ulid } from "../core";
import {
  deleteRunBundleSteps,
  discardIdleRunBundleUploadsSteps,
  discardStaleRunBundlesSteps,
  discardSupersededRunBundlesSteps,
  insertRunBundleSteps,
  latestReadyRunBundleSteps,
  lockRunBundleUsageSteps,
  reclaimableRunBundlesSteps,
  runBundleSteps,
  touchRunBundleSteps,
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
  RUN_BUNDLE_RUN_MAX_BUNDLES,
  RUN_BUNDLE_RUN_MAX_BYTES,
  RunBundleChunkSchema,
  RunBundleFinishSchema,
  type RunBundleFinish,
  type RunBundleKind,
} from "../runner-protocol";
import type { RunnerWork } from "../runner-work";

/** An upload unfinished this long is discarded even while its run is live. */
export const RUN_BUNDLE_PARTIAL_UPLOAD_MS = 24 * 60 * 60 * 1000;
/**
 * How long a reserved chunk's object write may still land, or a reader may wait between chunks,
 * before a discarded bundle's objects are deleted. An upload idle this long no longer counts
 * against its run's limits once the run reaches them.
 */
export const RUN_BUNDLE_RESERVATION_MS = 10 * 60 * 1000;

export class RunBundleRefusedError extends Error {}
export class RunBundleConflictError extends Error {}
/** A malformed request: 400, so a runner can tell it apart from a revoked grant. */
export class RunBundleInvalidError extends Error {}
/** The run already holds as many bundles or bytes as it may: 413. */
export class RunBundleLimitError extends Error {}

export type RunBundleAccess = { runnerId: string; runId: string; token: string };

/** A ready bundle: everything a replacement needs to rebuild and publish it from its base. */
export type RunBundleReceipt = Omit<
  RunBundleRow,
  "runnerId" | "status" | "createdAt" | "storedBytes" | "reservedAt" | Sealed
> & {
  [field in Sealed]: NonNullable<RunBundleRow[field]>;
};
type Sealed = "sha256" | "baseSha" | "candidateSha" | "readyAt";

function refused(): never {
  throw new RunBundleRefusedError("Run bundle request is refused");
}
function invalid(): never {
  throw new RunBundleInvalidError("Run bundle request is malformed");
}
function limited(): never {
  throw new RunBundleLimitError("Run bundle limit is reached");
}
function conflict(): never {
  throw new RunBundleConflictError("Run bundle conflicts with the stored bundle");
}
function unavailable(): never {
  throw new RunFileStorageError("Run bundle storage is unavailable");
}
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function receiptOf(row: RunBundleRow): RunBundleReceipt {
  if (row.status !== "ready") refused();
  const {
    runnerId: _r,
    status: _s,
    createdAt: _c,
    storedBytes: _b,
    reservedAt: _t,
    ...receipt
  } = row;
  return receipt as RunBundleReceipt;
}

function sameFinish(row: RunBundleRow, finish: RunBundleFinish) {
  return (
    row.sizeBytes === finish.sizeBytes &&
    row.sha256 === finish.sha256 &&
    row.baseSha === finish.baseSha &&
    row.candidateSha === finish.candidateSha &&
    row.expectedHead === finish.expectedHead &&
    Bun.deepEquals(row.outcome ?? null, finish.outcome)
  );
}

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
  /** Per-run limits; tests lower them. */
  limits?: { bundles: number; bytes: number };
}) {
  const { db, work, objects, key } = options;
  const limits = options.limits ?? {
    bundles: RUN_BUNDLE_RUN_MAX_BUNDLES,
    bytes: RUN_BUNDLE_RUN_MAX_BYTES,
  };
  if (key.length !== 32) throw new Error("Run bundle key is invalid.");
  const now = options.now ?? Date.now;
  const objectKey = (bundle: { workspaceId: string; id: string }, offset: number) =>
    `${S3_OBJECT_PREFIXES.runBundles}/${bundle.workspaceId}/${bundle.id}/${offset}`;
  // The bundle id and offset bind each sealed chunk to its place in exactly one bundle.
  const binding = (row: RunBundleRow, offset: number) => ({
    runId: row.id,
    generation: row.generation,
    offset,
    sha256: "",
  });
  async function readChunk(row: RunBundleRow, offset: number) {
    try {
      return openRunFileChunk(
        key,
        binding(row, offset),
        await objects.read(objectKey(row, offset)),
      );
    } catch (error) {
      journalCaught(error, "runner-bundles.read", null);
      unavailable();
    }
  }

  /**
   * Locks the run and returns its usage once `fits` accepts it. Past a limit, the run's idle
   * uploads other than `keepId` are discarded first, so abandoned ones stop holding its room.
   */
  function* roomSteps(
    q: Q,
    runId: string,
    fits: (usage: { bundles: number; bytes: number }) => boolean,
    keepId?: string,
  ) {
    let usage = yield* lockRunBundleUsageSteps(q, runId);
    if (fits(usage)) return usage;
    const at = now();
    const idle = yield* discardIdleRunBundleUploadsSteps(
      q,
      runId,
      at - RUN_BUNDLE_RESERVATION_MS,
      at,
      keepId,
    );
    if (idle) usage = yield* lockRunBundleUsageSteps(q, runId);
    if (!fits(usage)) limited();
    return usage;
  }

  /**
   * Authorizes the grant for the live generation and returns the bundle it addresses. With
   * `create`, the run is locked first and a new bundle counts against the run's limits.
   */
  function* rowForSteps(q: Q, access: RunBundleAccess, address: RunBundleAddress, create = false) {
    const { command } = yield* work.authorizeSteps(q, {
      ...access,
      generation: address.generation,
    });
    if (command.type !== "run") refused();
    const identity = yield* work.identitySteps(q, access.runnerId);
    if (identity.workspaceId !== command.workspaceId) refused();
    if (create) yield* lockRunBundleUsageSteps(q, address.runId);
    let row = yield* runBundleSteps(q, address, true);
    if (!row && create) {
      yield* roomSteps(q, address.runId, (usage) => usage.bundles < limits.bundles);
      yield* insertRunBundleSteps(q, {
        id: ulid(),
        workspaceId: command.workspaceId,
        repository: `${command.repository.owner}/${command.repository.repo}`,
        itemId: command.itemId,
        commandId: command.id,
        runnerId: access.runnerId,
        ...address,
        createdAt: now(),
        reservedAt: now(),
      });
      row = yield* runBundleSteps(q, address, true);
    }
    if (!row || row.status === "discarded" || row.commandId !== command.id) refused();
    return row;
  }

  async function* chunks(row: RunBundleRow) {
    for (let offset = 0; offset < row.storedBytes; offset += RUN_BUNDLE_CHUNK_BYTES) {
      // Each chunk keeps a prune off the bundle's objects for another reservation window.
      await db.run((q) => touchRunBundleSteps(q, row.id, now()));
      const bytes = await readChunk(row, offset);
      if (bytes.length !== Math.min(RUN_BUNDLE_CHUNK_BYTES, row.storedBytes - offset))
        unavailable();
      yield bytes;
    }
  }

  /**
   * Deletes a chunk written for a bundle a prune already reclaimed: no prune would find it again.
   * A bundle still on record keeps the chunk for its own prune.
   */
  async function dropOrphan(row: RunBundleRow, offset: number) {
    try {
      if (await db.run((q) => runBundleSteps(q, { id: row.id }))) return;
      await objects.delete(objectKey(row, offset));
    } catch (error) {
      journalCaught(error, "runner-bundles.upload.orphan", null);
    }
  }

  return {
    async upload(access: RunBundleAccess, raw: unknown) {
      const parsed = RunBundleChunkSchema.safeParse(raw);
      if (!parsed.success) invalid();
      const chunk = parsed.data;
      const bytes = Buffer.from(chunk.data, "base64");
      if (
        !bytes.length ||
        bytes.length > RUN_BUNDLE_CHUNK_BYTES ||
        bytes.toString("base64") !== chunk.data ||
        hash(bytes) !== chunk.sha256 ||
        chunk.offset % RUN_BUNDLE_CHUNK_BYTES !== 0 ||
        chunk.offset + bytes.length > RUN_BUNDLE_MAX_BYTES
      )
        invalid();
      const end = chunk.offset + bytes.length;
      const { generation, kind, sequence } = chunk;
      const address = { runId: access.runId, generation, kind, sequence };
      const reserved = await db.transaction(function* (q) {
        const row = yield* rowForSteps(q, access, address, true);
        if (chunk.offset < row.storedBytes) return { row, stored: true };
        if (row.status !== "uploading") conflict();
        // A chunk reserved by an interrupted or concurrent write may be written again.
        if (row.storedBytes !== chunk.offset) refused();
        yield* roomSteps(
          q,
          access.runId,
          (usage) => usage.bytes - row.sizeBytes + end <= limits.bytes,
          row.id,
        );
        yield* updateRunBundleSteps(q, row.id, { sizeBytes: end, reservedAt: now() });
        return { row, stored: false };
      });
      if (reserved.stored) {
        if (!(await readChunk(reserved.row, chunk.offset)).equals(bytes)) conflict();
        return { offset: end, duplicate: true };
      }
      try {
        await objects.write(
          objectKey(reserved.row, chunk.offset),
          sealRunFileChunk(key, binding(reserved.row, chunk.offset), bytes),
        );
      } catch (error) {
        journalCaught(error, "runner-bundles.upload.write", null);
        unavailable();
      }
      // Re-authorize: a bundle discarded meanwhile keeps the write reserved for the prune.
      const reservedId = reserved.row.id;
      const raced = await db
        .transaction(function* (q) {
          const row = yield* rowForSteps(q, access, address);
          // A prune reclaimed the reserved bundle and a new one took its address.
          if (row.id !== reservedId) refused();
          // A concurrent request for the same chunk stored it first.
          if (row.storedBytes >= end) return row;
          if (row.sizeBytes !== end || row.storedBytes !== chunk.offset) refused();
          yield* updateRunBundleSteps(q, row.id, { storedBytes: end });
          return null;
        })
        .catch(async (error: unknown) => {
          await dropOrphan(reserved.row, chunk.offset);
          throw error;
        });
      if (raced) {
        if (!(await readChunk(raced, chunk.offset)).equals(bytes)) conflict();
        return { offset: end, duplicate: true };
      }
      return { offset: end, duplicate: false };
    },

    async finish(access: RunBundleAccess, raw: unknown): Promise<RunBundleReceipt> {
      const parsed = RunBundleFinishSchema.safeParse(raw);
      if (!parsed.success) invalid();
      const finish = parsed.data;
      const { generation, kind, sequence } = finish;
      const address = { runId: access.runId, generation, kind, sequence };
      const check = function* (q: Q) {
        const row = yield* rowForSteps(q, access, address);
        if (finish.outcome && finish.outcome.commandId !== row.commandId) refused();
        if (row.status === "ready") {
          if (!sameFinish(row, finish)) conflict();
          return row;
        }
        if (row.storedBytes !== finish.sizeBytes || row.sizeBytes !== row.storedBytes) refused();
        return row;
      };
      const initial = await db.transaction(check);
      if (initial.status === "ready") return receiptOf(initial);
      const digest = createHash("sha256");
      for await (const bytes of chunks(initial)) digest.update(bytes);
      if (digest.digest("hex") !== finish.sha256) conflict();
      return db.transaction(function* (q) {
        // Same lock order as an upload: the run, then its bundles.
        yield* lockRunBundleUsageSteps(q, access.runId);
        const row = yield* check(q);
        if (row.status === "ready") return receiptOf(row);
        const ready = {
          status: "ready" as const,
          sha256: finish.sha256,
          baseSha: finish.baseSha,
          candidateSha: finish.candidateSha,
          expectedHead: finish.expectedHead,
          outcome: finish.outcome,
          readyAt: now(),
        };
        yield* updateRunBundleSteps(q, row.id, ready);
        yield* discardSupersededRunBundlesSteps(q, row, ready.readyAt);
        return receiptOf({ ...row, ...ready });
      });
    },

    async receipt(id: string, workspaceId: string): Promise<RunBundleReceipt | null> {
      const row = await db.run((q) => runBundleSteps(q, { id }));
      if (row?.status !== "ready" || row.workspaceId !== workspaceId) return null;
      return receiptOf(row);
    },

    async latest(itemId: string, kind: RunBundleKind): Promise<RunBundleReceipt | null> {
      const row = await db.run((q) => latestReadyRunBundleSteps(q, itemId, kind));
      return row && receiptOf(row);
    },

    async *read(receipt: Pick<RunBundleReceipt, "id" | "workspaceId">) {
      const row = await db.run((q) => runBundleSteps(q, { id: receipt.id }));
      if (row?.status !== "ready" || row.workspaceId !== receipt.workspaceId) refused();
      const digest = createHash("sha256");
      for await (const bytes of chunks(row)) {
        digest.update(bytes);
        yield bytes;
      }
      if (digest.digest("hex") !== row.sha256) unavailable();
    },

    /**
     * Discards stale bundles, then deletes the objects of discarded ones. A bundle that fails to
     * delete is journaled and left for the next prune; the rest are still reclaimed.
     */
    async prune(): Promise<number> {
      const at = now();
      const discarded = await db.transaction((q) =>
        discardStaleRunBundlesSteps(q, at - RUN_BUNDLE_PARTIAL_UPLOAD_MS, at),
      );
      for (let after = ""; ;) {
        const batch = await db.run((q) =>
          reclaimableRunBundlesSteps(q, at - RUN_BUNDLE_RESERVATION_MS, 64, after),
        );
        if (!batch.length) return discarded;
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
    },
  };
}
export type RunBundles = ReturnType<typeof createRunBundles>;
