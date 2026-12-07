import { journalCaught } from "../journal";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import type {
  ArtifactSnapshot,
  PublishArtifactHook,
  PublishArtifactRequest,
  PublishedArtifact,
} from "../acp";
import {
  linearSessionGenerationSteps,
  beginArtifactAttemptSteps,
  requestArtifactAttachmentSteps,
  artifactAttachmentRequestedSteps,
  completeArtifactAttemptSteps,
  enqueueOutboxOnceSteps,
  getArtifactSteps,
  getEvidenceSteps,
  latestEvidence,
  listEvidenceSteps,
  markArtifactSteps,
  saveArtifactSteps,
  type Db,
  type Q,
  type Steps,
} from "../db";
import type { StoredEvidence, WorkItemRecord } from "../db";
import type { LinearFileTransfer, PreparedLinearUpload } from "../linear";
import { readSecretFile, removeSecret, saveSecret, secretFileExists } from "../credentials";
import type { PublishedEvidence } from "../closeout-spec";
import { pawsIssueUrl } from "./open-findings";
import { rejectedEvidenceIdsSteps } from "../questions";

export function createLinearArtifactReader(options: { store: Db; secretsDir: string }) {
  const { store } = options;
  return async (
    id: string,
    signal?: AbortSignal,
  ): Promise<{ bytes: Uint8Array; mimeType: string; displayName: string } | null> => {
    signal?.throwIfAborted();
    if (!/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(id)) return null;
    const artifact = await store.run((q) => getArtifactSteps(q, id));
    if (artifact === null) return null;
    const directory = join(options.secretsDir, "linear-artifacts");
    for (const path of [options.secretsDir, directory]) {
      const info = await lstat(path);
      if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) !== 0)
        throw new Error("Artifact storage must be a private directory");
    }
    const bytes = await readPrivate(join(directory, `${artifact.id}.bytes`), 10 * 1024 * 1024);
    signal?.throwIfAborted();
    if (bytes.byteLength !== artifact.sizeBytes || digest(bytes) !== artifact.sha256)
      throw new Error("Artifact snapshot integrity check failed");
    return { bytes, mimeType: artifact.mimeType, displayName: artifact.displayName };
  };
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
    source: Blob;
  }): Promise<{ id: string }>;
};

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
              row.sha256 === artifact.sha256,
          ) ??
          (await options.evidence.save({
            itemId: options.itemId,
            runId: context.runId,
            checkId: evidence.checkId,
            attempt: evidence.attempt,
            displayName: artifact.displayName,
            headCommit: evidence.headCommit,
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
      const key = JSON.stringify([
        artifact.path,
        artifact.displayName,
        artifact.mimeType,
        artifact.sha256,
      ]);
      const existing = inflight.get(key);
      if (existing) return existing;
      const pending = publish(
        artifact,
        context.runId,
        context.signal,
        publicationIdentity(context.request ?? { path: artifact.path }),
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
  ): Promise<PublishedArtifact> {
    signal.throwIfAborted();
    const bytes = new Uint8Array(await artifact.bytes.arrayBuffer());
    if (
      bytes.byteLength > 10 * 1024 * 1024 ||
      bytes.byteLength !== artifact.sizeBytes ||
      digest(bytes) !== artifact.sha256
    ) {
      throw new Error("Artifact snapshot is invalid");
    }
    await guardDirectory(options.secretsDir);
    const directory = join(options.secretsDir, "linear-artifacts");
    await guardDirectory(directory);
    const row = await store.run((q) =>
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
          state: "pending",
          assetUrl: null,
        },
        now(),
      ),
    );
    const snapshotPath = join(directory, `${row.id}.bytes`);
    try {
      await readPrivate(snapshotPath, 10 * 1024 * 1024);
    } catch (error) {
      if (!isMissing(error)) throw error;
      journalCaught(
        error,
        "artifacts.publish.readPrivate",
        options.itemId,
        "optional file may be absent",
      );
      await writeAtomic(snapshotPath, bytes);
    }
    const persisted = await readPrivate(snapshotPath, 10 * 1024 * 1024);
    if (digest(persisted) !== row.sha256 || persisted.byteLength !== row.sizeBytes) {
      throw new Error("Artifact snapshot integrity check failed");
    }
    const manifestPath = join(directory, `${row.id}.upload`);
    const grantPath = join(options.secretsDir, `linear-upload-${row.id}`);
    const prepare = async (): Promise<PreparedLinearUpload> => {
      const upload = await options.files.prepareUpload({
        filename: row.displayName,
        contentType: row.mimeType,
        size: row.sizeBytes,
        signal,
      });
      await saveUpload(manifestPath, grantPath, upload, now());
      return upload;
    };
    let assetUrl = row.assetUrl;
    if (assetUrl === null) {
      try {
        const manifest = await readManifest(manifestPath);
        let remoteMissing = false;
        if (manifest !== null) {
          if (
            manifest.filename !== row.displayName ||
            manifest.contentType !== row.mimeType ||
            manifest.size !== row.sizeBytes
          ) {
            throw new Error("Artifact upload state does not match the snapshot");
          }
          try {
            const remote = await options.files.download({ url: manifest.assetUrl, signal });
            if (digest(remote.bytes) === row.sha256) assetUrl = manifest.assetUrl;
          } catch (error) {
            signal.throwIfAborted();
            if (!(error instanceof Error) || !error.message.includes("HTTP 404")) throw error;
            journalCaught(error, "artifacts.publish.download", options.itemId);
            remoteMissing = true;
          }
        }
        if (assetUrl === null) {
          const grant =
            manifest !== null && manifest.expiresAt > now() ? readGrant(grantPath) : null;
          let upload: PreparedLinearUpload =
            manifest !== null && grant !== null ? { ...manifest, ...grant } : await prepare();
          try {
            assetUrl = (await options.files.uploadPrepared({ upload, bytes: persisted, signal }))
              .assetUrl;
          } catch (error) {
            signal.throwIfAborted();
            if (!remoteMissing || !(error instanceof Error) || !error.message.includes("HTTP 403"))
              throw error;
            journalCaught(error, "artifacts.publish.uploadPrepared", options.itemId);
            upload = await prepare();
            assetUrl = (await options.files.uploadPrepared({ upload, bytes: persisted, signal }))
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
    await store.transaction(function* (q) {
      yield* markArtifactSteps(q, row.id, uploaded);
      if (yield* artifactAttachmentRequestedSteps(q, options.itemId, identityHash)) {
        if (!options.issueId) throw new Error("Issue attachment is unavailable");
        yield* enqueueOutboxOnceSteps(q, {
          target: "linear",
          op: "linear.attachment",
          delivery: "ordered",
          priority: 0,
          orderingKey: options.sessionId,
          idempotencyKey: `artifact-card:${options.sessionId}:${generation}:${row.id}`,
          generation,
          now: now(),
          payload: {
            id: row.id,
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
        idempotencyKey: `artifact:${options.sessionId}:${generation}:${row.id}`,
        generation,
        now: now(),
        payload: { id: row.id, sessionId: options.sessionId, kind: "thought", body },
      });
    });
    if (secretFileExists(grantPath)) await removeSecret(grantPath);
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

type UploadManifest = {
  filename: string;
  contentType: string;
  size: number;
  assetUrl: string;
  expiresAt: number;
};

async function readManifest(path: string): Promise<UploadManifest | null> {
  try {
    const text = new TextDecoder().decode(await readPrivate(path, 64 * 1024));
    const { filename, contentType, size, assetUrl, expiresAt } = JSON.parse(text);
    return { filename, contentType, size, assetUrl, expiresAt: Number(expiresAt ?? 0) };
  } catch (error) {
    if (!isMissing(error)) throw new Error("Artifact upload state is invalid", { cause: error });
    journalCaught(error, "artifacts.readManifest", null, "optional file may be absent");
    return null;
  }
}

function readGrant(path: string): Pick<PreparedLinearUpload, "uploadUrl" | "headers"> | null {
  const text = readSecretFile(path, false);
  if (text === null) return null;
  const { uploadUrl, headers } = JSON.parse(text);
  return { uploadUrl, headers };
}

async function saveUpload(
  manifestPath: string,
  grantPath: string,
  upload: Omit<PreparedLinearUpload, "uploadUrl" | "headers"> &
    Partial<PreparedLinearUpload> & { expiresAt?: number },
  preparedAt: number,
): Promise<void> {
  const { uploadUrl, headers, filename, contentType, size, assetUrl } = upload;
  if (uploadUrl !== undefined)
    await saveSecret(grantPath, JSON.stringify({ uploadUrl, headers: headers ?? [] }));
  const expiresAt = upload.expiresAt ?? preparedAt + UPLOAD_GRANT_MS;
  const manifest: UploadManifest = { filename, contentType, size, assetUrl, expiresAt };
  await writeAtomic(manifestPath, new TextEncoder().encode(JSON.stringify(manifest)));
}

export async function convertLinearUploadManifests(secretsDir: string, now = Date.now()) {
  const directory = join(secretsDir, "linear-artifacts");
  const names = await readdir(directory).catch((error: unknown) => {
    if (!isMissing(error)) throw error;
    journalCaught(error, "artifacts.convertLinearUploadManifests", null, "no artifacts yet");
    return [];
  });
  let converted = 0;
  for (const name of names) {
    const match = /^(.+)\.upload$/.exec(name);
    if (match === null) continue;
    const path = join(directory, name);
    const grantPath = join(secretsDir, `linear-upload-${match[1]}`);
    try {
      const upload = JSON.parse(new TextDecoder().decode(await readPrivate(path, 64 * 1024)));
      if (upload.uploadUrl !== undefined || upload.headers !== undefined) {
        await saveUpload(path, grantPath, upload, now);
        converted++;
      } else if (Number(upload.expiresAt ?? 0) <= now && secretFileExists(grantPath))
        await removeSecret(grantPath);
    } catch (error) {
      journalCaught(error, "artifacts.convertLinearUploadManifests.file");
    }
  }
  return converted;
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
