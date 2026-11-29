import {
  aliasedTable,
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  lte,
  or,
  sql,
} from "drizzle-orm";
import { type Q, type Steps, type Db } from "./db";
import { jsonText } from "./json-text";

/** How many conflict restarts within how many days make a file hot. */
export type ConflictProneRule = { conflicts: number; days: number };

const DAY_MS = 24 * 60 * 60 * 1000;

/** A file that sent work back for merge-queue conflicts often enough within the rule's window. */
export type HotFile = {
  /** `owner/repo` as the item is bound to it. */
  repository: string;
  path: string;
  /** Conflict restarts that named or touched the file. */
  conflicts: number;
  /** Linear identifiers of the items those restarts sent back. */
  items: string[];
};

export function* getCandidatePathsSteps(q: Q, itemId: string, head: string) {
  const { candidateRisk } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ paths: jsonText(q, candidateRisk.changedPaths) })
      .from(candidateRisk)
      .where(and(eq(candidateRisk.itemId, itemId), eq(candidateRisk.headSha, head))),
  );
  if (row?.paths == null) return null;
  const paths: unknown = JSON.parse(row.paths);
  if (!Array.isArray(paths) || !paths.every((path) => typeof path === "string"))
    throw new Error("Invalid stored candidate paths");
  return paths as string[];
}

/** Exact-head changed paths. Unknown paths must never be mistaken for an empty change. */
export async function getCandidatePaths(
  store: Db,
  itemId: string,
  head: string,
): Promise<string[] | null> {
  return store.run((q) => getCandidatePathsSteps(q, itemId, head));
}

/** Same-millisecond candidates of an item are told apart by head, the table's natural key. */
export function* latestCandidatePathsSteps(q: Q): Steps<Map<string, string[]>> {
  const { candidateRisk } = q.t;
  const later = aliasedTable(candidateRisk, "later");
  const latest = q.orm
    .select({ head: later.headSha })
    .from(later)
    .where(and(eq(later.itemId, candidateRisk.itemId), isNotNull(later.changedPaths)))
    .orderBy(desc(later.recordedAt), desc(later.headSha))
    .limit(1);
  const rows = yield* q.all(
    q.orm
      .select({ itemId: candidateRisk.itemId, paths: jsonText(q, candidateRisk.changedPaths) })
      .from(candidateRisk)
      .where(eq(candidateRisk.headSha, sql`(${latest})`)),
  );
  return new Map(rows.map((row) => [row.itemId, JSON.parse(row.paths) as string[]]));
}

/**
 * The paths of each item's latest candidate, by item id. An item Paws has not published a
 * candidate for has no entry: its files are unknown.
 */
export async function latestCandidatePaths(store: Db): Promise<Map<string, string[]>> {
  return store.run((q) => latestCandidatePathsSteps(q));
}

/**
 * The paths of the item's candidate `head`, or else of the latest candidate it published by `at`.
 * Later publications never change it, so a past conflict or merge keeps the files it had.
 */
function* candidatePathsAtSteps(q: Q, itemId: string, head: string | null, at: number) {
  const { candidateRisk } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ paths: jsonText(q, candidateRisk.changedPaths) })
      .from(candidateRisk)
      .where(
        and(
          eq(candidateRisk.itemId, itemId),
          isNotNull(candidateRisk.changedPaths),
          or(eq(candidateRisk.headSha, head ?? ""), lte(candidateRisk.recordedAt, at)),
        ),
      )
      .orderBy(
        desc(sql`${candidateRisk.headSha} = ${head ?? ""}`),
        desc(candidateRisk.recordedAt),
        desc(candidateRisk.headSha),
      )
      .limit(1),
  );
  return row ? (JSON.parse(row.paths) as string[]) : [];
}

export type MergedPaths = { at: number; paths: string[] };

export function* mergedPathsSinceSteps(q: Q, since: number): Steps<MergedPaths[]> {
  const { remoteMergeFact } = q.t;
  const merges = yield* q.all(
    q.orm
      .select({ itemId: remoteMergeFact.itemId, at: remoteMergeFact.confirmedAt })
      .from(remoteMergeFact)
      .where(gt(remoteMergeFact.confirmedAt, since)),
  );
  const found: MergedPaths[] = [];
  for (const merge of merges)
    found.push({
      at: merge.at,
      paths: yield* candidatePathsAtSteps(q, merge.itemId, null, merge.at),
    });
  return found;
}

/** Lower-case `owner/repo`, the key hot files and the scheduler compare repositories by. */
export function repositoryKey(owner: string, repo: string): string {
  return `${owner}/${repo}`.toLowerCase();
}

export function* hotFilesSteps(q: Q, now: number, rule: ConflictProneRule): Steps<HotFile[]> {
  const { candidateRisk, rebaseReturn, remoteMergeFact, workItem, workItemRepository } = q.t;
  const since = now - rule.days * DAY_MS;
  const returns = yield* q.all(
    q.orm
      .select({
        itemId: rebaseReturn.itemId,
        identifier: workItem.linearIdentifier,
        owner: workItemRepository.owner,
        repo: workItemRepository.repo,
        files: jsonText(q, rebaseReturn.files),
        base: candidateRisk.baseSha,
        paths: jsonText(q, candidateRisk.changedPaths),
        at: rebaseReturn.recordedAt,
      })
      .from(rebaseReturn)
      .innerJoin(workItem, eq(workItem.id, rebaseReturn.itemId))
      .innerJoin(workItemRepository, eq(workItemRepository.itemId, rebaseReturn.itemId))
      .leftJoin(
        candidateRisk,
        and(
          eq(candidateRisk.itemId, rebaseReturn.itemId),
          eq(candidateRisk.headSha, rebaseReturn.candidate),
        ),
      )
      .where(
        and(
          gt(rebaseReturn.recordedAt, since),
          inArray(rebaseReturn.reason, ["merge", "github_queue"]),
        ),
      )
      .orderBy(asc(rebaseReturn.recordedAt), asc(rebaseReturn.jobId)),
  );
  if (!returns.length) return [];
  const shas = [
    ...new Set(returns.flatMap((row) => (row.files === null && row.base ? [row.base] : []))),
  ];
  const bases = shas.length
    ? yield* q.all(
        q.orm
          .select({
            owner: remoteMergeFact.repositoryOwner,
            repo: remoteMergeFact.repositoryName,
            sha: remoteMergeFact.mergeSha,
            at: remoteMergeFact.confirmedAt,
          })
          .from(remoteMergeFact)
          .where(inArray(remoteMergeFact.mergeSha, shas)),
      )
    : [];
  const baseAt = (key: string, sha: string | null) =>
    bases.find((base) => base.sha === sha && repositoryKey(base.owner, base.repo) === key)?.at;
  const times = returns.flatMap((row) => {
    const at =
      row.files === null ? baseAt(repositoryKey(row.owner, row.repo), row.base) : undefined;
    return at === undefined ? [] : [at];
  });
  const confirmed = times.length
    ? yield* q.all(
        q.orm
          .select({
            itemId: remoteMergeFact.itemId,
            owner: remoteMergeFact.repositoryOwner,
            repo: remoteMergeFact.repositoryName,
            at: remoteMergeFact.confirmedAt,
          })
          .from(remoteMergeFact)
          .where(gt(remoteMergeFact.confirmedAt, Math.min(...times))),
      )
    : [];
  const merges = [];
  for (const merge of confirmed)
    merges.push({ ...merge, paths: yield* candidatePathsAtSteps(q, merge.itemId, null, merge.at) });
  const found = new Map<string, HotFile>();
  for (const row of returns) {
    const at = row.at!;
    const key = repositoryKey(row.owner, row.repo);
    let files = row.files === null ? null : (JSON.parse(row.files) as string[]);
    if (files === null) {
      const based = baseAt(key, row.base);
      const merged = new Set(
        merges
          .filter(
            (merge) =>
              based !== undefined &&
              merge.itemId !== row.itemId &&
              merge.at > based &&
              merge.at <= at &&
              repositoryKey(merge.owner, merge.repo) === key,
          )
          .flatMap((merge) => merge.paths),
      );
      files =
        based === undefined || row.paths === null
          ? []
          : (JSON.parse(row.paths) as string[]).filter((path) => merged.has(path));
    }
    for (const path of new Set(files)) {
      const id = `${key}\0${path}`;
      const hot = found.get(id) ?? {
        repository: `${row.owner}/${row.repo}`,
        path,
        conflicts: 0,
        items: [],
      };
      hot.conflicts += 1;
      const name = row.identifier ?? row.itemId;
      if (!hot.items.includes(name)) hot.items.push(name);
      found.set(id, hot);
    }
  }
  return [...found.values()]
    .filter((file) => file.conflicts >= rule.conflicts)
    .sort(
      (left, right) =>
        right.conflicts - left.conflicts ||
        left.repository.localeCompare(right.repository) ||
        left.path.localeCompare(right.path),
    );
}

/**
 * Files that caused at least `rule.conflicts` conflicts with main in the `rule.days` before `now`, from merge and GitHub
 * merge queue restarts, most conflicts first. A restart records its conflicting files when the
 * lane's rebase named them. A restart without them counts the files the candidate it returned
 * shares with other pull requests that merged into the same repository after the candidate's
 * base merged and no later than the restart.
 */
export async function hotFiles(
  store: Db,
  now: number,
  rule: ConflictProneRule,
): Promise<HotFile[]> {
  return await store.run((q) => hotFilesSteps(q, now, rule));
}
