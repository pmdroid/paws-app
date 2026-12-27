import { journalCaught } from "../journal";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { type PublishArtifactHook, type PublishedArtifact } from "../acp";
import {
  linearSessionGenerationSteps,
  enqueueOutboxOnceSteps,
  getArtifactSteps,
  getArtifactUploadSteps,
  getEvidenceSteps,
  latestEvidence,
  listAllArtifactsSteps,
  listEvidenceSteps,
  saveArtifactUploadSteps,
  storeArtifactObjectSteps,
  type Db,
  type Q,
  type Steps,
} from "../db";
import type { StoredArtifact, StoredEvidence, WorkItemRecord } from "../db";
import { readSecretFile, removeSecret, sealSecret, secretFileExists } from "../credentials";
import { missingRunFileObject, RUN_FILE_CHUNK_BYTES, type RunFileObjects } from "../run-files";
import type { PublishedEvidence } from "../closeout-spec";
import { pawsIssueUrl } from "./open-findings";
import { rejectedEvidenceIdsSteps } from "../questions";

type LinearArtifactObjects = () => RunFileObjects | null;

const SNAPSHOT_LIMIT = 10 * 1024 * 1024;

export function createLinearArtifactReader(options: {
  store: Db;
  secretsDir: string;
  objects?: LinearArtifactObjects;
}) {
  const { store } = options;
  return async (
    id: string,
    signal?: AbortSignal,
  ): Promise<{ bytes: Uint8Array; mimeType: string; displayName: string } | null> => {
    signal?.throwIfAborted();
    if (!/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(id)) return null;
    const artifact = await store.run((q) => getArtifactSteps(q, id));
    if (artifact === null) return null;
    const bytes = await readSnapshot(artifact, options);
    signal?.throwIfAborted();
    if (bytes === null) throw missingSnapshot(artifact);
    if (!matches(bytes, artifact)) throw new Error("Artifact snapshot integrity check failed");
    return { bytes, mimeType: artifact.mimeType, displayName: artifact.displayName };
  };
}

function missingSnapshot(artifact: StoredArtifact): Error {
  const where = artifact.objectKey
    ? `shared storage at ${artifact.objectKey}`
    : `local storage under secrets/linear-artifacts on this host`;
  return new Error(
    `Artifact ${artifact.id} snapshot is missing from ${where}. Publishing the same file again restores it.`,
  );
}

function matches(bytes: Uint8Array, artifact: Pick<StoredArtifact, "sizeBytes" | "sha256">) {
  return bytes.byteLength === artifact.sizeBytes && digest(bytes) === artifact.sha256;
}

async function readSnapshot(
  artifact: StoredArtifact,
  options: { secretsDir: string; objects?: LinearArtifactObjects },
): Promise<Uint8Array | null> {
  if (artifact.sizeBytes > SNAPSHOT_LIMIT) throw new Error("Artifact snapshot is too large");
  if (artifact.objectKey) {
    const objects = options.objects?.() ?? null;
    if (objects === null)
      throw new Error(
        `Artifact ${artifact.id} is in shared storage, and this Paws instance has no shared storage configured`,
      );
    const parts: Uint8Array[] = [];
    for (let n = 0; n * RUN_FILE_CHUNK_BYTES < artifact.sizeBytes; n++) {
      try {
        parts.push(await objects.read(`${artifact.objectKey}/${n}`));
      } catch (error) {
        if (!missingRunFileObject(error)) throw error;
        journalCaught(error, "artifacts.readSnapshot.object", artifact.itemId, "object is missing");
        return null;
      }
    }
    return new Uint8Array(Buffer.concat(parts));
  }
  const directory = join(options.secretsDir, "linear-artifacts");
  try {
    for (const path of [options.secretsDir, directory]) {
      const info = await lstat(path);
      if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) !== 0)
        throw new Error("Artifact storage must be a private directory");
    }
    return await readPrivate(join(directory, `${artifact.id}.bytes`), SNAPSHOT_LIMIT);
  } catch (error) {
    if (!isMissing(error)) throw error;
    journalCaught(error, "artifacts.readSnapshot.local", artifact.itemId, "file is missing");
    return null;
  }
}

export async function publishedEvidence(store: Db, itemId: string): Promise<PublishedEvidence[]> {
  return await store.run((q) => publishedEvidenceSteps(q, itemId));
}

export function* publishedEvidenceSteps(q: Q, itemId: string): Steps<PublishedEvidence[]> {
  const rejected = yield* rejectedEvidenceIdsSteps(q, itemId);
  return latestEvidence(yield* listEvidenceSteps(q, itemId))
    .filter((row) => !rejected.has(row.id))
    .map((row) => ({
      id: row.id,
      checkId: row.checkId,
      media: row.mediaType.startsWith("video/") ? "video" : "image",
      commit: row.headCommit,
    }));
}

export type EvidenceSink = {
  save(input: {
    itemId: string;
    runId: string;
    checkId: string;
    attempt: number;
    displayName: string;
    headCommit: string;
    baseline?: boolean;
    source: Blob;
  }): Promise<{ id: string }>;
};

const MB = 1024 * 1024;

export const EVIDENCE_INLINE_LIMITS = { image: 10 * MB, video: 50 * MB };

function* evidenceFilesSteps(q: Q, itemId: string): Steps<StoredEvidence[]> {
  const rejected = yield* rejectedEvidenceIdsSteps(q, itemId);
  const latest = new Map<string, StoredEvidence>();
  for (const row of yield* listEvidenceSteps(q, itemId))
    latest.set(JSON.stringify([row.checkId, row.displayName]), row);
  return [...latest.values()].filter((row) => !rejected.has(row.id));
}

function evidenceCount(rows: readonly StoredEvidence[]): string {
  const videos = rows.filter((row) => row.mediaType.startsWith("video/")).length;
  const screenshots = rows.length - videos;
  return [
    ...(videos ? [`${videos} video${videos === 1 ? "" : "s"}`] : []),
    ...(screenshots ? [`${screenshots} screenshot${screenshots === 1 ? "" : "s"}`] : []),
  ].join(" and ");
}

export function evidenceSectionUrl(publicUrl: string, item: WorkItemRecord): string | null {
  const page = pawsIssueUrl(publicUrl, item);
  return page && `${page}#evidence-gallery`;
}

/* Why: One thought per evidence check at `head`: "Closeout evidence for `visual-proof`: 16
 * screenshots. See them in Paws: <link>". A check without files gets none. The key names the
 * check and the head, so a later round at the same head posts nothing new. The images stay in
 * Paws and on the pull request.
 */
export async function evidenceThoughts(
  store: Db,
  input: { itemId: string; checkIds: readonly string[]; head: string; link: string },
): Promise<{ key: string; body: string }[]> {
  const files = await store.run((q) => evidenceFilesSteps(q, input.itemId));
  return input.checkIds.flatMap((checkId) => {
    const rows = files.filter((row) => row.checkId === checkId);
    if (rows.length === 0) return [];
    return [
      {
        key: `${input.itemId}:evidence:${checkId}:${input.head}`,
        body: `Closeout evidence for \`${checkId}\`: ${evidenceCount(rows)}. See them in Paws: ${input.link}`,
      },
    ];
  });
}

function* enqueueEvidenceUploadSteps(
  q: Q,
  sessionId: string,
  generation: number,
  evidenceId: string,
  now: number,
) {
  yield* enqueueOutboxOnceSteps(q, {
    target: "linear",
    op: "linear.evidence",
    delivery: "ordered",
    priority: 0,
    orderingKey: sessionId,
    idempotencyKey: `evidence:${sessionId}:${generation}:${evidenceId}`,
    generation,
    now,
    payload: { evidenceId },
  });
}

export function evidenceFileUrl(publicUrl: string, id: string): string {
  return `${publicUrl.replace(/\/+$/, "")}/evidence/${encodeURIComponent(id)}`;
}

export async function createEvidenceArtifactPublisher(options: {
  store: Db;
  evidence: EvidenceSink;
  publicUrl: string;
  itemId: string;
  sessionId: string;
  uploads?: boolean;
  reviewed?: (checkId: string) => Promise<boolean>;
  linear?: PublishArtifactHook;
  now?: () => number;
}): Promise<PublishArtifactHook> {
  const now = options.now ?? Date.now;
  const store = options.store;
  const generation = await store.run((q) => linearSessionGenerationSteps(q, options.sessionId));
  const inflight = new Map<string, Promise<PublishedArtifact>>();
  return {
    async begin(request, context) {
      if (context.evidence) return { async complete() {} };
      if (!options.linear) throw new Error("Linear file uploads are unavailable");
      return (await options.linear.begin?.(request, context)) ?? { async complete() {} };
    },
    publish(artifact, context) {
      const evidence = context.evidence;
      if (!evidence)
        return options.linear
          ? options.linear.publish(artifact, context)
          : Promise.reject(new Error("Linear file uploads are unavailable"));
      const key = JSON.stringify([
        context.runId,
        evidence.checkId,
        evidence.attempt,
        evidence.headCommit,
        artifact.displayName,
        artifact.sha256,
        evidence.baseline === true,
      ]);
      const existing = inflight.get(key);
      if (existing) return existing;
      const pending = (async (): Promise<PublishedArtifact> => {
        context.signal.throwIfAborted();
        const stored =
          (await store.run((q) => listEvidenceSteps(q, options.itemId))).find(
            (row) =>
              row.runId === context.runId &&
              row.checkId === evidence.checkId &&
              row.attempt === evidence.attempt &&
              row.headCommit === evidence.headCommit &&
              row.displayName === artifact.displayName &&
              row.sha256 === artifact.sha256 &&
              (row.baseline ?? false) === (evidence.baseline === true),
          ) ??
          (await options.evidence.save({
            itemId: options.itemId,
            runId: context.runId,
            checkId: evidence.checkId,
            attempt: evidence.attempt,
            displayName: artifact.displayName,
            headCommit: evidence.headCommit,
            ...(evidence.baseline === true ? { baseline: true } : {}),
            source: artifact.bytes,
          }));
        const url = evidenceFileUrl(options.publicUrl, stored.id);
        const row = await store.run((q) => getEvidenceSteps(q, stored.id));
        const kind = row?.mediaType.startsWith("video/") ? "video" : "image";
        const inline = row !== null && row.sizeBytes <= EVIDENCE_INLINE_LIMITS[kind];
        if (inline && options.uploads && ((await options.reviewed?.(evidence.checkId)) ?? false))
          await store.transaction((q) =>
            enqueueEvidenceUploadSteps(q, options.sessionId, generation, stored.id, now()),
          );
        return { url, displayName: artifact.displayName };
      })().finally(() => inflight.delete(key));
      inflight.set(key, pending);
      return pending;
    },
  };
}

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function readPrivate(path: string, limit: number): Promise<Uint8Array> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size > limit)
      throw new Error("Artifact storage file is invalid");
    return new Uint8Array(await file.readFile());
  } finally {
    await file.close();
  }
}

const UPLOAD_GRANT_MS = 10 * 60 * 1000;

export async function importLinearUploadManifests(
  store: Db,
  secretsDir: string,
  now = Date.now(),
): Promise<number> {
  const directory = join(secretsDir, "linear-artifacts");
  const names = await readdir(directory).catch((error: unknown) => {
    if (!isMissing(error)) throw error;
    journalCaught(error, "artifacts.importLinearUploadManifests", null, "no artifacts yet");
    return [];
  });
  let imported = 0;
  for (const name of names) {
    const match = /^(.+)\.upload$/.exec(name);
    if (match === null) continue;
    const id = match[1]!;
    const path = join(directory, name);
    const grantPath = join(secretsDir, `linear-upload-${id}`);
    try {
      const manifest = JSON.parse(new TextDecoder().decode(await readPrivate(path, 64 * 1024)));
      const expiresAt = manifest?.expiresAt ?? now + UPLOAD_GRANT_MS;
      // Security: Keep a manifest Paws can't read on disk rather than store a made-up destination.
      if (typeof manifest?.assetUrl !== "string" || !manifest.assetUrl.startsWith("https://"))
        throw new Error(`Linear upload manifest ${name} has no asset URL`);
      if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt))
        throw new Error(`Linear upload manifest ${name} has an invalid expiry`);
      const grant =
        manifest.uploadUrl !== undefined
          ? { uploadUrl: manifest.uploadUrl, headers: manifest.headers ?? [] }
          : JSON.parse(readSecretFile(grantPath, false) ?? "null");
      const sealed =
        grant === null
          ? null
          : sealSecret(secretsDir, `linear-upload-${id}`, JSON.stringify(grant));
      const saved = await store.transaction(function* (q) {
        if ((yield* getArtifactSteps(q, id)) === null) return false;
        if ((yield* getArtifactUploadSteps(q, id)) !== null) return false;
        yield* saveArtifactUploadSteps(
          q,
          id,
          {
            assetUrl: manifest.assetUrl,
            expiresAt,
            preparedAt: now,
          },
          sealed,
        );
        return true;
      });
      if (saved) imported++;
      await unlink(path);
      if (secretFileExists(grantPath)) await removeSecret(grantPath);
    } catch (error) {
      journalCaught(error, "artifacts.importLinearUploadManifests.file");
    }
  }
  return imported;
}

export type LinearSnapshotBackfill = {
  copied: string[];
  alreadyShared: string[];
  missing: string[];
  corrupt: string[];
  unreadable: string[];
  failed: string[];
};

export async function backfillLinearSnapshots(options: {
  store: Db;
  secretsDir: string;
  objects: RunFileObjects;
}): Promise<LinearSnapshotBackfill> {
  const { store, secretsDir, objects } = options;
  const shared = { secretsDir, objects: () => objects };
  const local = { secretsDir };
  const report: LinearSnapshotBackfill = {
    copied: [],
    alreadyShared: [],
    missing: [],
    corrupt: [],
    unreadable: [],
    failed: [],
  };
  for (const row of await store.run(listAllArtifactsSteps)) {
    let copy: "none" | "differs" | "unread" = "none";
    if (row.objectKey) {
      try {
        const stored = await readSnapshot(row, shared);
        if (stored !== null && matches(stored, row)) {
          report.alreadyShared.push(row.id);
          continue;
        }
        if (stored !== null) copy = "differs";
      } catch (error) {
        journalCaught(error, "artifacts.backfillLinearSnapshots.shared", row.itemId);
        copy = "unread";
      }
    }
    let original: Uint8Array | null;
    try {
      original = await readSnapshot({ ...row, objectKey: null }, local);
    } catch (error) {
      journalCaught(error, "artifacts.backfillLinearSnapshots.local", row.itemId);
      report.unreadable.push(row.id);
      continue;
    }
    if (original === null) {
      ({ none: report.missing, differs: report.corrupt, unread: report.failed })[copy].push(row.id);
      continue;
    }
    if (!matches(original, row)) {
      report.corrupt.push(row.id);
      continue;
    }
    const objectKey = row.objectKey ?? `linear-artifacts/${row.id}`;
    try {
      for (let n = 0; n === 0 || n * RUN_FILE_CHUNK_BYTES < original.byteLength; n++)
        await objects.write(
          `${objectKey}/${n}`,
          original.subarray(n * RUN_FILE_CHUNK_BYTES, (n + 1) * RUN_FILE_CHUNK_BYTES),
        );
      const written = await readSnapshot({ ...row, objectKey }, shared);
      if (written === null || !matches(written, row))
        throw new Error(`Artifact ${row.id} did not read back from shared storage as written`);
      if (row.objectKey !== objectKey)
        await store.run((q) => storeArtifactObjectSteps(q, row.id, objectKey));
    } catch (error) {
      journalCaught(error, "artifacts.backfillLinearSnapshots.copy", row.itemId);
      report.failed.push(row.id);
      continue;
    }
    report.copied.push(row.id);
  }
  return report;
}

export async function unimportedLinearUploadManifests(secretsDir: string): Promise<string[]> {
  const names = await readdir(join(secretsDir, "linear-artifacts")).catch((error: unknown) => {
    if (!isMissing(error)) throw error;
    journalCaught(error, "artifacts.unimportedLinearUploadManifests", null, "no artifacts yet");
    return [];
  });
  return names
    .map((name) => /^(.+)\.upload$/.exec(name)?.[1])
    .filter((id) => id !== undefined)
    .sort();
}

function isMissing(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");
}
