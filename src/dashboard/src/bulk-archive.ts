import type { IssueListItem } from "./contract";

export type BulkArchiveTarget = { itemId: string; version: number };

export type BulkArchiveReply = { status: number; stale?: boolean };

export type BulkArchiveOutcome = {
  archived: boolean;
  succeeded: string[];
  stale: BulkArchiveTarget[];
  failed: BulkArchiveTarget[];
};

type ListedTask = Pick<IssueListItem, "id" | "version" | "archivable" | "archivedAt">;

export const BULK_ARCHIVE_CONCURRENCY = 4;

const wantsChange = (item: ListedTask, archived: boolean) =>
  item.archivable === true &&
  typeof item.version === "number" &&
  (item.archivedAt !== undefined) !== archived;

export function freezeBulkArchive(
  items: readonly ListedTask[],
  selected: Iterable<string>,
  archived: boolean,
): BulkArchiveTarget[] {
  const ids = new Set(selected);
  return items
    .filter((item) => ids.has(item.id) && wantsChange(item, archived))
    .map((item) => ({ itemId: item.id, version: item.version! }));
}

export async function runBulkArchive(
  targets: readonly BulkArchiveTarget[],
  archived: boolean,
  send: (body: BulkArchiveTarget & { archived: boolean }) => Promise<BulkArchiveReply>,
  limit = BULK_ARCHIVE_CONCURRENCY,
): Promise<BulkArchiveOutcome> {
  const replies: (BulkArchiveReply | null)[] = Array.from({ length: targets.length }, () => null);
  let next = 0;
  const worker = async () => {
    while (next < targets.length) {
      const index = next++;
      const target = targets[index]!;
      replies[index] = await send({ ...target, archived }).catch(() => null);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(Math.max(1, limit), targets.length) }, () => worker()),
  );
  const outcome: BulkArchiveOutcome = { archived, succeeded: [], stale: [], failed: [] };
  targets.forEach((target, index) => {
    const reply = replies[index];
    if (reply?.status === 200) outcome.succeeded.push(target.itemId);
    else if (reply?.status === 409 && reply.stale === true) outcome.stale.push(target);
    else outcome.failed.push(target);
  });
  return outcome;
}

export function retryBulkArchive(
  outcome: BulkArchiveOutcome,
  fresh: readonly ListedTask[],
): BulkArchiveTarget[] {
  const unresolved = [...outcome.stale, ...outcome.failed].map((target) => target.itemId);
  return freezeBulkArchive(fresh, unresolved, outcome.archived);
}
