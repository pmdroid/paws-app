import { journalCaught } from "../journal";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  ArtifactRejectedError,
  type ArtifactSnapshot,
  type PublishArtifactHook,
  type PublishArtifactRequest,
  type PublishedArtifact,
} from "../acp";
import {
  linearSessionGenerationSteps,
  beginArtifactAttemptSteps,
  requestArtifactAttachmentSteps,
  artifactAttachmentRequestedSteps,
  completeArtifactAttemptSteps,
  enqueueOutboxOnceSteps,
  getArtifactSteps,
  getArtifactUploadGrantSteps,
  getArtifactUploadSteps,
  getEvidenceSteps,
  latestEvidence,
  listAllArtifactsSteps,
  listEvidenceSteps,
  markArtifactSteps,
  removeArtifactUploadGrantSteps,
  saveArtifactSteps,
  saveArtifactUploadSteps,
  storeArtifactObjectSteps,
  type Db,
  type Q,
  type Steps,
} from "../db";
import type { StoredArtifact, StoredEvidence, WorkItemRecord } from "../db";
import type { LinearFileTransfer, PreparedLinearUpload } from "../linear";
import {
  openSecret,
  readSecretFile,
  removeSecret,
  sealSecret,
  secretFileExists,
} from "../credentials";
import { missingRunFileObject, RUN_FILE_CHUNK_BYTES, type RunFileObjects } from "../run-files";
import type { PublishedEvidence } from "../closeout-spec";
import { pawsIssueUrl } from "./open-findings";
import { rejectedEvidenceIdsSteps } from "../questions";

export type LinearArtifactObjects = () => RunFileObjects | null;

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

async function writeSnapshotObject(
  store: Db,
  artifact: StoredArtifact,
  bytes: Uint8Array,
  options: { secretsDir: string; objects?: LinearArtifactObjects },
): Promise<StoredArtifact> {
  const objects = options.objects?.() ?? null;
  if (objects === null) {
    if (artifact.objectKey)
      throw new Error(
        `Artifact ${artifact.id} is in shared storage, and this Paws instance has no shared storage configured`,
      );
    await guardDirectory(options.secretsDir);
    const directory = join(options.secretsDir, "linear-artifacts");
    await guardDirectory(directory);
    await writeAtomic(join(directory, `${artifact.id}.bytes`), bytes);
    return artifact;
  }
  const objectKey = artifact.objectKey ?? `linear-artifacts/${artifact.id}`;
  for (let n = 0; n * RUN_FILE_CHUNK_BYTES < bytes.byteLength; n++)
    await objects.write(
      `${objectKey}/${n}`,
      bytes.subarray(n * RUN_FILE_CHUNK_BYTES, (n + 1) * RUN_FILE_CHUNK_BYTES),
    );
  if (artifact.objectKey !== objectKey)
    await store.run((q) => storeArtifactObjectSteps(q, artifact.id, objectKey));
  return { ...artifact, objectKey };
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

/** Where Closeout videos and screenshots go. `src/index.ts` passes the evidence store. */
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

const PULL_REQUEST_TYPES = new Set(["text/markdown", "text/html"]);

function refuseUnpublishable(request: PublishArtifactRequest | undefined, mimeType: string) {
  if (request?.pullRequest === true && !PULL_REQUEST_TYPES.has(mimeType))
    throw new ArtifactRejectedError("pullRequest publishes only Markdown or HTML files");
}

const MB = 1024 * 1024;

/** The largest evidence files Paws uploads to Linear. Larger ones keep only the Paws link. */
export const EVIDENCE_INLINE_LIMITS = { image: 10 * MB, video: 50 * MB };

/**
 * The files Closeout counts for each check: the latest per display name, without rejected ones.
 * Pull request screenshots pick their files the same way.
 */
function* evidenceFilesSteps(q: Q, itemId: string): Steps<StoredEvidence[]> {
  const rejected = yield* rejectedEvidenceIdsSteps(q, itemId);
  const latest = new Map<string, StoredEvidence>();
  for (const row of yield* listEvidenceSteps(q, itemId))
    latest.set(JSON.stringify([row.checkId, row.displayName]), row);
  return [...latest.values()].filter((row) => !rejected.has(row.id));
}

/** "16 screenshots" or "1 video and 2 screenshots". */
function evidenceCount(rows: readonly StoredEvidence[]): string {
  const videos = rows.filter((row) => row.mediaType.startsWith("video/")).length;
  const screenshots = rows.length - videos;
  return [
    ...(videos ? [`${videos} video${videos === 1 ? "" : "s"}`] : []),
    ...(screenshots ? [`${screenshots} screenshot${screenshots === 1 ? "" : "s"}`] : []),
  ].join(" and ");
}

/** The item page's evidence gallery in Paws. */
export function evidenceSectionUrl(publicUrl: string, item: WorkItemRecord): string | null {
  const page = pawsIssueUrl(publicUrl, item);
  return page && `${page}#evidence-gallery`;
}

/**
 * One thought per evidence check at `head`: "Closeout evidence for `visual-proof`: 16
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

/**
 * The one "Closeout evidence" card on the issue, linking to the item's evidence in Paws. One row
 * per head: Linear updates the attachment with the same URL on the same issue, so a new head
 * changes the subtitle ("16 screenshots at b7c55c8") and adds no card.
 */
export async function enqueueEvidenceCard(
  store: Db,
  input: {
    sessionId: string;
    generation: number;
    item: WorkItemRecord;
    link: string;
    head: string;
    now: number;
  },
): Promise<void> {
  await store.transaction(function* (q) {
    const rows = yield* evidenceFilesSteps(q, input.item.id);
    if (rows.length === 0) return;
    yield* enqueueOutboxOnceSteps(q, {
      target: "linear",
      op: "linear.attachment",
      delivery: "ordered",
      priority: 0,
      orderingKey: input.sessionId,
      generation: input.generation,
      idempotencyKey: `evidence-card:${input.sessionId}:${input.generation}:${input.head}`,
      payload: {
        id: randomUUID(),
        itemId: input.item.id,
        issueId: input.item.linearIssueId,
        title: "Closeout evidence",
        subtitle: `${evidenceCount(rows)} at ${input.head.slice(0, 7)}`,
        url: input.link,
        evidence: true,
      },
      now: input.now,
    });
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

export const PULL_REQUEST_PROOF_LIMIT = 4;

export function inlineEvidenceImage(row: StoredEvidence): boolean {
  return row.mediaType.startsWith("image/") && row.sizeBytes <= EVIDENCE_INLINE_LIMITS.image;
}

export function* pullRequestEvidenceIdsSteps(
  q: Q,
  input: { itemId: string; head: string; sessionId: string; uploads: boolean; now: number },
): Steps<string[]> {
  const rejected = yield* rejectedEvidenceIdsSteps(q, input.itemId);
  const rows = latestEvidence(
    (yield* listEvidenceSteps(q, input.itemId)).filter((row) => row.headCommit === input.head),
  ).filter((row) => !rejected.has(row.id));
  if (input.uploads) {
    const generation = yield* linearSessionGenerationSteps(q, input.sessionId);
    for (const row of rows.filter(inlineEvidenceImage).slice(0, PULL_REQUEST_PROOF_LIMIT)) {
      if (!row.assetUrl)
        yield* enqueueEvidenceUploadSteps(q, input.sessionId, generation, row.id, input.now);
    }
  }
  return rows.map((row) => row.id);
}

export function evidenceFileUrl(publicUrl: string, id: string): string {
  return `${publicUrl.replace(/\/+$/, "")}/evidence/${encodeURIComponent(id)}`;
}

/**
 * Keeps a video or screenshot published with a Closeout check id in the evidence store. Nothing
 * is posted per file: Closeout posts one thought per check, and one card after the PR response.
 * With `uploads`, a file of a visual review check within `EVIDENCE_INLINE_LIMITS` is uploaded to
 * Linear (`linear.evidence`) so the review question can embed it.
 * Every other artifact goes to `linear`, unchanged.
 */
export async function createEvidenceArtifactPublisher(options: {
  store: Db;
  evidence: EvidenceSink;
  publicUrl: string;
  itemId: string;
  sessionId: string;
  /** Upload evidence to Linear. The outbox handler needs the Linear file transfer. */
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

export async function createLinearArtifactPublisher(options: {
  store: Db;
  files: LinearFileTransfer;
  secretsDir: string;
  objects?: LinearArtifactObjects;
  itemId: string;
  issueId?: string;
  sessionId: string;
  now?: () => number;
}): Promise<PublishArtifactHook> {
  const now = options.now ?? Date.now;
  const store = options.store;
  const generation = await store.run((q) => linearSessionGenerationSteps(q, options.sessionId));
  const inflight = new Map<string, Promise<PublishedArtifact>>();
  return {
    async begin(request, context) {
      context.signal.throwIfAborted();
      if (request.mimeType !== undefined) refuseUnpublishable(request, request.mimeType);
      const identityHash = publicationIdentity(request);
      if (request.attachToIssue === true && !options.issueId)
        throw new Error("Issue attachment is unavailable");
      const version = await store.transaction(function* (q) {
        const nextVersion = yield* beginArtifactAttemptSteps(q, options.itemId, identityHash);
        if (request.attachToIssue === true)
          yield* requestArtifactAttachmentSteps(q, options.itemId, identityHash);
        return nextVersion;
      });
      return {
        async complete() {
          await store.run((q) =>
            completeArtifactAttemptSteps(q, options.itemId, identityHash, version),
          );
        },
      };
    },
    publish(artifact, context) {
      try {
        refuseUnpublishable(context.request, artifact.mimeType);
      } catch (error) {
        return Promise.reject(error);
      }
      const pullRequest = context.request?.pullRequest === true;
      const key = JSON.stringify([
        artifact.path,
        artifact.displayName,
        artifact.mimeType,
        artifact.sha256,
        pullRequest,
      ]);
      const existing = inflight.get(key);
      if (existing) return existing;
      const pending = publish(
        artifact,
        context.runId,
        context.signal,
        publicationIdentity(context.request ?? { path: artifact.path }),
        pullRequest,
      ).finally(() => inflight.delete(key));
      inflight.set(key, pending);
      return pending;
    },
  };

  async function publish(
    artifact: ArtifactSnapshot,
    runId: string,
    signal: AbortSignal,
    identityHash: string,
    pullRequest: boolean,
  ): Promise<PublishedArtifact> {
    signal.throwIfAborted();
    const bytes = new Uint8Array(await artifact.bytes.arrayBuffer());
    if (bytes.byteLength > SNAPSHOT_LIMIT || !matches(bytes, artifact))
      throw new Error("Artifact snapshot is invalid");
    const saved = await store.run((q) =>
      saveArtifactSteps(
        q,
        {
          id: randomUUID(),
          identityHash,
          itemId: options.itemId,
          runId,
          path: artifact.path,
          displayName: artifact.displayName,
          mimeType: artifact.mimeType,
          sizeBytes: artifact.sizeBytes,
          sha256: artifact.sha256,
          pullRequest,
          state: "pending",
          assetUrl: null,
        },
        now(),
      ),
    );
    const unshared = saved.objectKey == null && (options.objects?.() ?? null) !== null;
    let row = saved;
    let persisted = unshared ? null : await readSnapshot(row, options);
    if (persisted === null) {
      row = await writeSnapshotObject(store, row, bytes, options);
      persisted = await readSnapshot(row, options);
      if (persisted === null) throw missingSnapshot(row);
    }
    if (!matches(persisted, row)) throw new Error("Artifact snapshot integrity check failed");
    const snapshot = persisted;
    const grantName = `linear-upload-${row.id}`;
    const prepare = async (): Promise<PreparedLinearUpload> => {
      const upload = await options.files.prepareUpload({
        filename: row.displayName,
        contentType: row.mimeType,
        size: row.sizeBytes,
        signal,
      });
      const preparedAt = now();
      const sealed = sealSecret(
        options.secretsDir,
        grantName,
        JSON.stringify({ uploadUrl: upload.uploadUrl, headers: upload.headers ?? [] }),
      );
      await store.transaction((q) =>
        saveArtifactUploadSteps(
          q,
          row.id,
          { assetUrl: upload.assetUrl, expiresAt: preparedAt + UPLOAD_GRANT_MS, preparedAt },
          sealed,
        ),
      );
      return upload;
    };
    let assetUrl = row.assetUrl;
    if (assetUrl === null) {
      try {
        const prepared = await store.run((q) => getArtifactUploadSteps(q, row.id));
        let remoteMissing = false;
        if (prepared !== null) {
          try {
            const remote = await options.files.download({ url: prepared.assetUrl, signal });
            if (digest(remote.bytes) === row.sha256) assetUrl = prepared.assetUrl;
          } catch (error) {
            signal.throwIfAborted();
            if (!(error instanceof Error) || !error.message.includes("HTTP 404")) throw error;
            journalCaught(error, "artifacts.publish.download", options.itemId);
            remoteMissing = true;
          }
        }
        if (assetUrl === null) {
          const sealed =
            prepared !== null && prepared.expiresAt > now()
              ? await store.run((q) => getArtifactUploadGrantSteps(q, row.id))
              : null;
          let upload: PreparedLinearUpload =
            prepared !== null && sealed !== null
              ? {
                  filename: row.displayName,
                  contentType: row.mimeType,
                  size: row.sizeBytes,
                  assetUrl: prepared.assetUrl,
                  ...openGrant(options.secretsDir, grantName, sealed),
                }
              : await prepare();
          try {
            assetUrl = (await options.files.uploadPrepared({ upload, bytes: snapshot, signal }))
              .assetUrl;
          } catch (error) {
            signal.throwIfAborted();
            if (!remoteMissing || !(error instanceof Error) || !error.message.includes("HTTP 403"))
              throw error;
            journalCaught(error, "artifacts.publish.uploadPrepared", options.itemId);
            upload = await prepare();
            assetUrl = (await options.files.uploadPrepared({ upload, bytes: snapshot, signal }))
              .assetUrl;
          }
        }
        const url = new URL(assetUrl);
        if (
          url.origin !== "https://uploads.linear.app" ||
          url.username ||
          url.password ||
          url.search ||
          url.hash
        ) {
          throw new Error("Artifact upload returned an invalid asset URL");
        }
      } catch (error) {
        await store.run((q) => markArtifactSteps(q, row.id, null));
        throw error;
      }
    }
    signal.throwIfAborted();
    const label = row.displayName.replace(/[\\[\]]/g, "\\$&");
    const body = `${row.mimeType.startsWith("image/") ? "!" : ""}[${label}](<${assetUrl}>)`;
    const uploaded = assetUrl;
    const artifactId = row.id;
    await store.transaction(function* (q) {
      yield* markArtifactSteps(q, artifactId, uploaded);
      yield* removeArtifactUploadGrantSteps(q, artifactId);
      if (yield* artifactAttachmentRequestedSteps(q, options.itemId, identityHash)) {
        if (!options.issueId) throw new Error("Issue attachment is unavailable");
        yield* enqueueOutboxOnceSteps(q, {
          target: "linear",
          op: "linear.attachment",
          delivery: "ordered",
          priority: 0,
          orderingKey: options.sessionId,
          idempotencyKey: `artifact-card:${options.sessionId}:${generation}:${artifactId}`,
          generation,
          now: now(),
          payload: {
            id: artifactId,
            itemId: options.itemId,
            issueId: options.issueId,
            title: row.displayName,
            url: uploaded,
          },
        });
      }
      yield* enqueueOutboxOnceSteps(q, {
        target: "linear",
        op: "activity",
        delivery: "ordered",
        priority: 0,
        orderingKey: options.sessionId,
        idempotencyKey: `artifact:${options.sessionId}:${generation}:${artifactId}`,
        generation,
        now: now(),
        payload: { id: artifactId, sessionId: options.sessionId, kind: "thought", body },
      });
    });
    return { url: assetUrl, displayName: row.displayName };
  }
}

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function guardDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink())
    throw new Error("Artifact storage must be a private directory");
  await chmod(path, 0o700);
}

async function writeSnapshot(path: string, bytes: Uint8Array): Promise<void> {
  let file;
  try {
    file = await open(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "EEXIST") {
      journalCaught(error, "artifacts.writeSnapshot.open", null, "path may already exist");
      return;
    }
    throw error;
  }
  try {
    await file.writeFile(bytes);
    await file.sync();
  } finally {
    await file.close();
  }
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

function openGrant(
  secretsDir: string,
  name: string,
  sealed: string,
): Pick<PreparedLinearUpload, "uploadUrl" | "headers"> {
  const { uploadUrl, headers } = JSON.parse(openSecret(secretsDir, name, sealed));
  return { uploadUrl, headers };
}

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
      // Keep a manifest Paws can't read on disk rather than store a made-up destination.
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
      // Saved now, or the database already holds this upload or no longer holds the artifact:
      // either way the file on disk is no longer the record of it.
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

async function writeAtomic(path: string, bytes: Uint8Array): Promise<void> {
  const temporary = `${path}.${randomUUID()}`;
  try {
    await writeSnapshot(temporary, bytes);
    await rename(temporary, path);
    const directory = await open(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } finally {
    await unlink(temporary).catch((caughtError1) => {
      journalCaught(
        caughtError1,
        "artifacts.writeAtomic.unlink",
        null,
        "optional file may be absent",
      );
    });
  }
}

function isMissing(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");
}

function publicationIdentity(request: PublishArtifactRequest): string {
  return createHash("sha256")
    .update(
      JSON.stringify(
        request.displayName === undefined
          ? ["path", request.path]
          : ["displayName", request.displayName],
      ),
    )
    .digest("hex");
}
