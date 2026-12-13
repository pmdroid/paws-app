import {
  getRetroSteps,
  listRetrosSteps,
  workItemSessionKeysSteps,
  type Q,
  type Retro,
  type Steps,
  type Db,
} from "../db";
import { memberRepositoriesSteps } from "../improvements";
import type { WorkspacePrincipal } from "../workspace";
import type { RetroArtifacts } from "./artifacts";
import type { RetroDigest } from "./digest";

type EvidenceSource = { itemId: string; identifier: string; repository: string };
type DigestIndex = {
  records: Map<string, EvidenceSource>;
  itemIds: string[];
  coverage: RetroDigestSize;
};

/** How much the frozen digest holds: sessions, counted records and context-only records. */
export type RetroDigestSize = { sessions: number; counted: number; context: number };

export type RetroReaderAccess = {
  retro: Retro;
  full: boolean;
  readable: ReadonlySet<string>;
  repositories: string[];
  sources: ReadonlyMap<string, EvidenceSource>;
  digest: RetroDigestSize;
};

const CACHE_LIMIT = 512;
const caches = new WeakMap<RetroArtifacts, Map<string, DigestIndex>>();

const EMPTY_INDEX: DigestIndex = {
  records: new Map(),
  itemIds: [],
  coverage: { sessions: 0, counted: 0, context: 0 },
};

function indexesOf(artifacts: RetroArtifacts) {
  let indexes = caches.get(artifacts);
  if (!indexes) caches.set(artifacts, (indexes = new Map()));
  return indexes;
}

function cachedIndex(artifacts: RetroArtifacts, retro: Retro): DigestIndex | null {
  if (retro.digestSha256 === null) return EMPTY_INDEX;
  const indexes = indexesOf(artifacts);
  const key = `${retro.id}:${retro.digestSha256}`;
  const cached = indexes.get(key);
  if (!cached) return null;
  indexes.delete(key);
  indexes.set(key, cached);
  return cached;
}

async function loadIndex(artifacts: RetroArtifacts, retro: Retro) {
  if (cachedIndex(artifacts, retro) !== null) return;
  const stored = await artifacts.read(retro.id, "digest");
  if (!stored.ok || stored.artifact.sha256 !== retro.digestSha256) return;
  let digest: RetroDigest;
  try {
    digest = JSON.parse(new TextDecoder().decode(stored.bytes)) as RetroDigest;
  } catch {
    return;
  }
  const index: DigestIndex = {
    records: new Map(
      digest.records.map((record) => [
        record.evidenceId,
        { itemId: record.itemId, identifier: record.identifier, repository: record.repository },
      ]),
    ),
    itemIds: [
      ...new Set([
        ...digest.sessions.map((session) => session.itemId),
        ...digest.records.map((record) => record.itemId),
      ]),
    ],
    coverage: {
      sessions: digest.sessions.length,
      counted: digest.records.filter((record) => record.scope !== "context").length,
      context: digest.records.filter((record) => record.scope === "context").length,
    },
  };
  const indexes = indexesOf(artifacts);
  if (indexes.size >= CACHE_LIMIT) indexes.delete(indexes.keys().next().value!);
  indexes.set(`${retro.id}:${retro.digestSha256}`, index);
}

export async function loadRetroReaderIndexes(
  store: Db,
  artifacts: RetroArtifacts,
  workspaceId: string,
): Promise<void> {
  for (const retro of await store.run((q) => listRetrosSteps(q, workspaceId)))
    await loadIndex(artifacts, retro);
}

export function* retroReaderAccessSteps(
  q: Q,
  artifacts: RetroArtifacts,
  principal: WorkspacePrincipal,
  sessionIds: readonly string[],
  retroId: string,
): Steps<RetroReaderAccess | null> {
  const retro = yield* getRetroSteps(q, retroId);
  if (retro === null || retro.workspaceId !== principal.workspaceId) return null;
  const index = cachedIndex(artifacts, retro);
  if (index === null) return null;
  const accessible = new Set(
    (yield* memberRepositoriesSteps(q, principal.workspaceId, principal.userId)).map((name) =>
      name.toLowerCase(),
    ),
  );
  const sessions = new Map(
    (yield* workItemSessionKeysSteps(q, index.itemIds)).map((row) => [row.id, row.sessionKey]),
  );
  const allowedSessions = new Set(sessionIds);
  const readableItem = (itemId: string) => {
    const key = sessions.get(itemId);
    return typeof key === "string" && allowedSessions.has(key);
  };
  const readable = new Set<string>();
  const repositories = new Set<string>();
  for (const [evidenceId, source] of index.records)
    if (accessible.has(source.repository.toLowerCase()) && readableItem(source.itemId)) {
      readable.add(evidenceId);
      repositories.add(source.repository.toLowerCase());
    }
  const full =
    retro.repositories.every((name) => accessible.has(name.toLowerCase())) &&
    index.itemIds.every(readableItem);
  return {
    retro,
    full,
    readable,
    repositories: full ? retro.repositories : [...repositories].sort(),
    sources: index.records,
    digest: index.coverage,
  };
}

export async function retroReaderAccess(
  store: Db,
  artifacts: RetroArtifacts,
  principal: WorkspacePrincipal,
  sessionIds: readonly string[],
  retroId: string,
): Promise<RetroReaderAccess | null> {
  const retro = await store.run((q) => getRetroSteps(q, retroId));
  if (retro === null || retro.workspaceId !== principal.workspaceId) return null;
  await loadIndex(artifacts, retro);
  return store.run((q) => retroReaderAccessSteps(q, artifacts, principal, sessionIds, retroId));
}

export function withRetroReaderIndexes<Rest extends unknown[], Result>(
  store: Db,
  artifacts: RetroArtifacts,
  handler: (request: Request, principal: WorkspacePrincipal, ...rest: Rest) => Promise<Result>,
) {
  return async (request: Request, principal: WorkspacePrincipal, ...rest: Rest) => {
    await loadRetroReaderIndexes(store, artifacts, principal.workspaceId);
    return handler(request, principal, ...rest);
  };
}
