import { and, asc, count, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { Q, Steps } from "./db";
import { itemKeySql } from "./item-key";
import {
  inPluginCollection,
  pluginValueIs,
  type StoredPluginRow,
  withItemsSteps,
} from "./plugin-store";
import { itemVisibleSql } from "./visible-items";

export type PluginPageRows = Readonly<{
  workspaceId: string;
  package: string;
  plugin: string;
  collection: string;
  version: number;
}>;
/* Security: Who reads the page. `keys` name the work that this person may see now. */
export type PluginPageReader = Readonly<{ admin: boolean; keys: readonly string[] }>;
export type PluginPageSort = Readonly<{ by: string | null; order: "up" | "down" }>;
export type PluginPageCursor = Readonly<{ value: string | null; id: number }>;

/* Security: A row's text can come from any of its sources, so one hidden source hides all of it, from admins too. A row without work is for admins only. */
function readable(q: Q, of: PluginPageRows, { admin, keys }: PluginPageReader) {
  const { pluginRow: r, pluginRowItem: l, workItem: i } = q.t;
  return and(
    eq(r.workspaceId, of.workspaceId),
    inPluginCollection(q.t, of),
    eq(r.version, of.version),
    sql`NOT EXISTS (SELECT 1 FROM ${l} JOIN ${i} ON ${i.id} = ${l.itemId}
      WHERE ${l.rowId} = ${r.id} AND (${itemVisibleSql(i, keys)}) IS NOT TRUE)`,
    admin ? undefined : sql`EXISTS (SELECT 1 FROM ${l} WHERE ${l.rowId} = ${r.id})`,
  );
}

type Read = Readonly<{
  of: PluginPageRows;
  reader: PluginPageReader;
  where: Readonly<Record<string, unknown>>;
}>;
const matching = (q: Q, { of, reader, where }: Read) =>
  and(
    readable(q, of, reader),
    ...Object.entries(where).map(([field, value]) => pluginValueIs(q.t, field, value)),
  );

/* Invariant: Ends with the ID, so a cursor misses no row and repeats none. A row without the value comes last. */
export function* pluginPageRowsSteps(
  q: Q,
  read: Read & { sort: PluginPageSort; after: PluginPageCursor | null; limit: number },
): Steps<{ rows: StoredPluginRow[]; next: PluginPageCursor | null }> {
  const { pluginRow: r } = q.t;
  const { sort, after, limit } = read;
  const value: SQL =
    sort.by === null
      ? sql`to_jsonb(${r.updatedAt})`
      : sql`NULLIF(${r.value} -> ${sort.by}::text, 'null'::jsonb)`;
  const past = sort.order === "up" ? sql`>` : sql`<`;
  const rest =
    after &&
    (after.value === null
      ? sql`${value} IS NULL AND ${r.id} ${past} ${after.id}`
      : sql`(${value} IS NULL OR ${value} ${past} ${after.value}::text::jsonb
          OR (${value} = ${after.value}::text::jsonb AND ${r.id} ${past} ${after.id}))`);
  const order = sort.order === "up" ? sql`ASC NULLS LAST` : sql`DESC NULLS LAST`;
  const found = yield* q.all(
    q.orm
      .select({ row: r, at: sql<string | null>`(${value})::text` })
      .from(r)
      .where(and(matching(q, read), rest ?? undefined))
      .orderBy(sql`${value} ${order}`, sql`${r.id} ${order}`)
      .limit(limit + 1),
  );
  const page = found.slice(0, limit);
  const last = page.at(-1);
  return {
    rows: yield* withItemsSteps(
      q,
      page.map(({ row }) => row),
    ),
    next: last && found.length > limit ? { value: last.at, id: last.row.id } : null,
  };
}

export function* pluginPageCountSteps(q: Q, read: Read): Steps<number> {
  const { pluginRow: r } = q.t;
  const found = yield* q.one(q.orm.select({ rows: count() }).from(r).where(matching(q, read)));
  return found?.rows ?? 0;
}

export function* pluginPageRowSteps(
  q: Q,
  of: PluginPageRows,
  reader: PluginPageReader,
  id: number,
): Steps<StoredPluginRow | null> {
  const { pluginRow: r } = q.t;
  const rows = yield* q.all(
    q.orm
      .select()
      .from(r)
      .where(and(readable(q, of, reader), eq(r.id, id))),
  );
  return (yield* withItemsSteps(q, rows))[0] ?? null;
}

export function* visibleWorkSteps(q: Q, ids: readonly string[], keys: readonly string[]) {
  if (!ids.length) return new Map<string, { key: string; title: string }>();
  const { workItem: i } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ id: i.id, key: itemKeySql(i), title: i.title })
      .from(i)
      .where(and(inArray(i.id, [...ids]), itemVisibleSql(i, keys)))
      .orderBy(asc(i.id)),
  );
  return new Map(rows.map(({ id, ...work }) => [id, work]));
}

/* Security: Those of `hosts` where the tracker keeps work that this person may see. No plugin writes these addresses. */
export function* trackerHostsSteps(
  q: Q,
  hosts: readonly string[],
  keys: readonly string[],
): Steps<string[]> {
  if (!hosts.length) return [];
  const { workItem: i } = q.t;
  const host = sql<string>`split_part(${i.issueUrl}, '/', 3)`;
  const rows = yield* q.all(
    q.orm
      .selectDistinct({ host })
      .from(i)
      .where(
        and(
          sql`${i.issueUrl} LIKE 'https://%'`,
          inArray(host, [...hosts]),
          itemVisibleSql(i, keys),
        ),
      ),
  );
  return rows.map((row) => row.host);
}
