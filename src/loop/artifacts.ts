import { type PublishArtifactHook, type PublishedArtifact } from "../acp";
import {
  linearSessionGenerationSteps,
  enqueueOutboxOnceSteps,
  getEvidenceSteps,
  latestEvidence,
  listEvidenceSteps,
  type Db,
  type Q,
  type Steps,
} from "../db";
import type { StoredEvidence, WorkItemRecord } from "../db";
import type { PublishedEvidence } from "../closeout-spec";
import { mediaKind } from "../evidence";
import { pawsIssueUrl } from "./open-findings";
import { rejectedEvidenceIdsSteps } from "../questions";

export async function publishedEvidence(store: Db, itemId: string): Promise<PublishedEvidence[]> {
  return await store.run((q) => publishedEvidenceSteps(q, itemId));
}

export function* publishedEvidenceSteps(q: Q, itemId: string): Steps<PublishedEvidence[]> {
  const rejected = yield* rejectedEvidenceIdsSteps(q, itemId);
  return latestEvidence(yield* listEvidenceSteps(q, itemId))
    .filter((row) => !rejected.has(row.id) && !row.copyDeletedAt)
    .flatMap((row) => {
      const media = mediaKind(row.mediaType);
      return media === "report"
        ? []
        : [{ id: row.id, checkId: row.checkId, media, commit: row.headCommit }];
    });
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
    json?: true;
    source: Blob;
  }): Promise<{ id: string }>;
};

const MB = 1024 * 1024;

export const EVIDENCE_INLINE_LIMITS = { image: 10 * MB, video: 50 * MB };

/* Invariant: Pictures and videos only. A check's JSON report stays in Paws. */
export function* evidenceFilesSteps(q: Q, itemId: string): Steps<StoredEvidence[]> {
  const rejected = yield* rejectedEvidenceIdsSteps(q, itemId);
  const latest = new Map<string, StoredEvidence>();
  for (const row of yield* listEvidenceSteps(q, itemId))
    latest.set(JSON.stringify([row.checkId, row.displayName]), row);
  return [...latest.values()].filter(
    (row) => !rejected.has(row.id) && mediaKind(row.mediaType) !== "report",
  );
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
              !row.copyDeletedAt &&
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
