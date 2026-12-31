import { eq } from "drizzle-orm";
import type { Q, Steps } from "./db";
import { itemWorkspaceIdsSteps } from "./item-phase-sources";
import { inPluginCollection, lockPluginRowsSteps } from "./plugin-store";
import {
  listReviewFindingsSteps,
  reviewFindingItemsSteps,
  type ReviewFindingRecord,
} from "./review-findings";
import { claimSettingSteps, readSettingSteps } from "./settings";

export const FINDINGS_ROWS = {
  package: "@pmdroid/paws-plugin-findings",
  plugin: "findings",
  collection: "findings",
} as const;
const MOVED = "findings-moved.v1";
const AT_ONCE = 500;

export function* findingsMovedSteps(q: Q): Steps<boolean> {
  return (yield* readSettingSteps(q, MOVED)) !== null;
}

export function* setFindingsMovedSteps(q: Q, findings: number, now: number) {
  yield* claimSettingSteps(q, MOVED, String(findings), now);
}

/* Invariant: Paws' own list and the plugin's rows are never both written. Whoever changes the old list asks here first, and the import holds the same lock. */
export function* oldFindingsClosedSteps(q: Q): Steps<boolean> {
  yield* lockPluginRowsSteps(q, FINDINGS_ROWS.package);
  return yield* findingsMovedSteps(q);
}

const chunks = <T>(all: readonly T[]): T[][] =>
  Array.from({ length: Math.ceil(all.length / AT_ONCE) }, (_, at) =>
    all.slice(at * AT_ONCE, (at + 1) * AT_ONCE),
  );

type OldFindingIssue = { identifier: string; url: string | null; itemId: string | null };
export type OldFinding = ReviewFindingRecord & {
  /* Why: The work that the finding came up in, by workspace. Work without one belongs to nobody who could see it. */
  work: ReadonlyMap<string, readonly string[]>;
  /* Why: A person pressed Follow up on the review card. Null while nobody knows if that made an issue. */
  followUp?: OldFindingIssue | null;
};

export function* oldFindingsSteps(q: Q): Steps<OldFinding[]> {
  const { reviewFindingIssue: issue, reviewFindingIssueClaim: claim } = q.t;
  const rows = (yield* listReviewFindingsSteps(q)).reverse();
  const links = new Map<number, string[]>();
  for (const some of chunks(rows))
    for (const [id, items] of yield* reviewFindingItemsSteps(
      q,
      some.map((row) => row.id),
    ))
      links.set(
        id,
        items.map(({ itemId }) => itemId),
      );
  const workspaces = new Map<string, string | null>();
  for (const some of chunks([...new Set([...links.values()].flat())]))
    for (const [id, workspaceId] of yield* itemWorkspaceIdsSteps(q, some))
      workspaces.set(id, workspaceId);
  const followUps = new Map<string, OldFindingIssue | null>();
  for (const { key, ...filed } of yield* q.all(
    q.orm
      .select({
        key: claim.findingKey,
        identifier: issue.identifier,
        url: issue.url,
        itemId: issue.itemId,
      })
      .from(claim)
      .leftJoin(issue, eq(issue.key, claim.key))
      .orderBy(claim.claimedAt),
  )) {
    const { identifier } = filed;
    if (identifier !== null) followUps.set(key, { ...filed, identifier });
    else if (!followUps.has(key)) followUps.set(key, null);
  }
  return rows.map((row) => {
    const work = Map.groupBy(links.get(row.id) ?? [], (id) => workspaces.get(id) ?? "");
    work.delete("");
    return { ...row, work, followUp: followUps.get(row.key) };
  });
}

export type FindingRowInput = {
  workspaceId: string;
  scope: string;
  key: string;
  version: number;
  value: unknown;
  addedHash: string;
  seen: number;
  itemIds: readonly string[];
};

export function* findingRowsSteps(q: Q) {
  const { pluginRow: r } = q.t;
  return yield* q.all(
    q.orm
      .select({
        ...{ id: r.id, workspaceId: r.workspaceId, scope: r.scope, key: r.rowKey },
        value: r.value,
      })
      .from(r)
      .where(inPluginCollection(q.t, FINDINGS_ROWS)),
  );
}

/* Why: Marked as imported, so they never expire and don't count towards the plugin's limit. */
export function* importFindingRowsSteps(q: Q, rows: readonly FindingRowInput[]): Steps<void> {
  const { pluginRow: r, pluginRowItem: i } = q.t;
  for (const some of chunks(rows)) {
    const ids = yield* q.all(
      q.orm
        .insert(r)
        .values(
          some.map(({ key: rowKey, seen, itemIds: _, ...row }) => ({
            ...FINDINGS_ROWS,
            ...row,
            ...{ rowKey, imported: 1, createdAt: seen, updatedAt: seen },
          })),
        )
        .returning({ id: r.id, workspaceId: r.workspaceId, scope: r.scope, key: r.rowKey }),
    );
    const idOf = new Map(ids.map((row) => [findingRowId(row), row.id]));
    const links = some.flatMap((row) =>
      row.itemIds.map((itemId) => ({ rowId: idOf.get(findingRowId(row))!, itemId })),
    );
    for (const part of chunks(links)) yield* q.exec(q.orm.insert(i).values(part));
  }
}

export const findingRowId = (row: Pick<FindingRowInput, "workspaceId" | "scope" | "key">) =>
  JSON.stringify([row.workspaceId, row.scope, row.key]);
