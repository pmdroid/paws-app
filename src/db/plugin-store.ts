import { and, asc, count, eq, gt, inArray, isNotNull, lt, ne, sql } from "drizzle-orm";
import { repositoryIdOf } from "../core";
import type { Q, Steps } from "./db";
import { itemWorkspaceIdsSteps } from "./item-phase-sources";
import type { pluginRow } from "./schema-pg";

/* Security: Every query starts from these three, so no plugin reaches rows of another one. */
export type PluginRowOwner = Readonly<{ workspaceId: string; package: string; plugin: string }>;
type RowPlace = Readonly<{ collection: string; scope: string }>;
export type StoredPluginRow = typeof pluginRow.$inferSelect & { itemIds: string[] };

/* Invariant: All writes to one package's rows take turns, also between Paws processes. So the limit holds, and no old version writes while the rows are converted. */
export function* lockPluginRowsSteps(q: Q, name: string) {
  yield* q.exec(
    q.orm
      .select({ lock: sql`pg_advisory_xact_lock(hashtextextended(${`plugin-rows:${name}`}, 0))` })
      .from(sql`(SELECT 1) AS lock_scope`),
  );
}

const ownedBy = ({ pluginRow: r }: Q["t"], owner: PluginRowOwner) =>
  and(
    eq(r.workspaceId, owner.workspaceId),
    eq(r.package, owner.package),
    eq(r.plugin, owner.plugin),
  );
const placedAt = ({ pluginRow: r }: Q["t"], { collection, scope }: RowPlace) =>
  and(eq(r.collection, collection), eq(r.scope, scope));

export function* withItemsSteps(
  q: Q,
  rows: readonly (typeof pluginRow.$inferSelect)[],
): Steps<StoredPluginRow[]> {
  if (!rows.length) return [];
  const { pluginRowItem: i } = q.t;
  const ids = rows.map(({ id }) => id);
  const links = Map.groupBy(
    yield* q.all(q.orm.select().from(i).where(inArray(i.rowId, ids)).orderBy(asc(i.itemId))),
    ({ rowId }) => rowId,
  );
  return rows.map((row) => ({
    ...row,
    itemIds: (links.get(row.id) ?? []).map(({ itemId }) => itemId),
  }));
}

export function* pluginRowSteps(
  q: Q,
  owner: PluginRowOwner,
  at: RowPlace & { key: string },
): Steps<StoredPluginRow | null> {
  const { pluginRow: r } = q.t;
  const rows = yield* q.all(
    q.orm
      .select()
      .from(r)
      .where(and(ownedBy(q.t, owner), placedAt(q.t, at), eq(r.rowKey, at.key))),
  );
  return (yield* withItemsSteps(q, rows))[0] ?? null;
}

/* Invariant: For Paws' own reads. A plugin finds its rows by their key and never by this number. */
export function* pluginRowByIdSteps(q: Q, id: number) {
  const { pluginRow: r } = q.t;
  return (yield* q.one(q.orm.select().from(r).where(eq(r.id, id)))) ?? null;
}

export const pluginValueIs = ({ pluginRow: r }: Q["t"], field: string, value: unknown) =>
  value === undefined
    ? sql`${r.value} -> ${field}::text IS NULL`
    : sql`${r.value} -> ${field}::text = ${JSON.stringify(value)}::text::jsonb`;

/* Invariant: In the order in which the rows were added, so a cursor misses none of them and repeats none. */
export function* listPluginRowsSteps(
  q: Q,
  owner: PluginRowOwner,
  input: RowPlace & {
    where: Readonly<Record<string, unknown>>;
    after: number;
    limit: number;
  },
) {
  const { pluginRow: r } = q.t;
  const rows = yield* q.all(
    q.orm
      .select()
      .from(r)
      .where(
        and(
          ownedBy(q.t, owner),
          placedAt(q.t, input),
          gt(r.id, input.after),
          ...Object.entries(input.where).map(([field, value]) => pluginValueIs(q.t, field, value)),
        ),
      )
      .orderBy(asc(r.id))
      .limit(input.limit),
  );
  return yield* withItemsSteps(q, rows);
}

/* Why: Imported history takes no room from what the plugin adds itself. */
export function* countPluginRowsSteps(q: Q, owner: PluginRowOwner): Steps<number> {
  const { pluginRow: r } = q.t;
  const added = and(ownedBy(q.t, owner), eq(r.imported, 0));
  const row = yield* q.one(q.orm.select({ rows: count() }).from(r).where(added));
  return row?.rows ?? 0;
}

export function* insertPluginRowSteps(
  q: Q,
  {
    key,
    ...row
  }: PluginRowOwner &
    RowPlace & { key: string; version: number; value: unknown; addedHash: string; now: number },
): Steps<number> {
  const { pluginRow: r } = q.t;
  const { now: createdAt, ...values } = row;
  const added = yield* q.one(
    q.orm
      .insert(r)
      .values({ ...values, rowKey: key, createdAt, updatedAt: createdAt })
      .returning({ id: r.id }),
  );
  return added!.id;
}

/* Invariant: A changed row loses its converted copy, so an update can't bring the old content back. */
export function* updatePluginRowSteps(q: Q, id: number, value: unknown, now: number) {
  const { pluginRow: r } = q.t;
  yield* q.exec(
    q.orm
      .update(r)
      .set({
        value,
        revision: sql`${r.revision} + 1`,
        nextValue: null,
        nextVersion: null,
        updatedAt: now,
      })
      .where(eq(r.id, id)),
  );
}

export function* deletePluginRowSteps(q: Q, id: number) {
  const { pluginRow: r } = q.t;
  yield* q.exec(q.orm.delete(r).where(eq(r.id, id)));
}

export function* linkPluginRowSteps(q: Q, rowId: number, itemId: string) {
  yield* q.exec(q.orm.insert(q.t.pluginRowItem).values({ rowId, itemId }).onConflictDoNothing());
}

/* Security: A plugin may only link work of the workspace and repository that its call is about. */
export function* pluginMayLinkSteps(
  q: Q,
  itemId: string,
  { workspaceId, repository }: { workspaceId: string; repository: string | null },
): Steps<boolean> {
  if ((yield* itemWorkspaceIdsSteps(q, [itemId])).get(itemId) !== workspaceId) return false;
  if (repository === null) return true;
  const { workItemRepository: b } = q.t;
  const bound = yield* q.one(q.orm.select().from(b).where(eq(b.itemId, itemId)));
  return bound !== undefined && repositoryIdOf(bound) === repository;
}

type InPackage = Pick<PluginRowOwner, "package" | "plugin"> & { collection: string };
export const inPluginCollection = (
  { pluginRow: r }: Q["t"],
  { package: name, plugin, collection }: InPackage,
) => and(eq(r.package, name), eq(r.plugin, plugin), eq(r.collection, collection));

/* Why: The rows of all workspaces that still need a copy in the shape of `version`. */
export function* unconvertedPluginRowsSteps(
  q: Q,
  { version, after, limit, ...of }: InPackage & { version: number; after: number; limit: number },
) {
  const { pluginRow: r } = q.t;
  return yield* q.all(
    q.orm
      .select({ id: r.id, version: r.version, value: r.value })
      .from(r)
      .where(
        and(
          inPluginCollection(q.t, of),
          ne(r.version, version),
          sql`${r.nextVersion} IS DISTINCT FROM ${version}`,
          gt(r.id, after),
        ),
      )
      .orderBy(asc(r.id))
      .limit(limit),
  );
}

export function* saveConvertedPluginRowsSteps(
  q: Q,
  rows: readonly { id: number; value: unknown }[],
  version: number,
) {
  if (!rows.length) return;
  const { pluginRow: r } = q.t;
  yield* q.exec(
    q.orm
      .update(r)
      .set({ nextValue: sql`converted.value`, nextVersion: version })
      .from(
        sql`jsonb_to_recordset(${JSON.stringify(rows)}::text::jsonb) AS converted(id bigint, value jsonb)`,
      )
      .where(eq(r.id, sql`converted.id`)),
  );
}

/* Invariant: Runs in the transaction that found no row without a copy, so all rows change their shape at once. */
export function* switchPluginRowsSteps(q: Q, of: InPackage, version: number) {
  const { pluginRow: r } = q.t;
  yield* q.exec(
    q.orm
      .update(r)
      .set({
        value: sql`${r.nextValue}`,
        version,
        // Why: The hash is of a value in the old shape, which no later repeat can have.
        addedHash: "",
        nextValue: null,
        nextVersion: null,
      })
      .where(and(inPluginCollection(q.t, of), eq(r.nextVersion, version))),
  );
}

/* Invariant: Another build may convert in another way, so it never takes over the copies of this one. */
export function* dropConvertedPluginRowsSteps(q: Q, name: string) {
  const { pluginRow: r } = q.t;
  yield* lockPluginRowsSteps(q, name);
  yield* q.exec(
    q.orm
      .update(r)
      .set({ nextValue: null, nextVersion: null })
      .where(and(eq(r.package, name), isNotNull(r.nextVersion))),
  );
}

/* Invariant: Imported history stays until a person decides about it. */
export function* expirePluginRowsSteps(q: Q, of: InPackage, before: number, limit: number) {
  const { pluginRow: r } = q.t;
  const old = and(inPluginCollection(q.t, of), lt(r.updatedAt, before), eq(r.imported, 0));
  const batch = q.orm.select({ id: r.id }).from(r).where(old).limit(limit);
  const gone = yield* q.all(
    q.orm
      .delete(r)
      .where(and(inArray(r.id, batch), old))
      .returning({ id: r.id }),
  );
  return gone.length;
}

export function* pluginRowCountsSteps(q: Q): Steps<Map<string, number>> {
  const { pluginRow: r } = q.t;
  const rows = yield* q.all(
    q.orm.select({ package: r.package, rows: count() }).from(r).groupBy(r.package),
  );
  return new Map(rows.map((row) => [row.package, row.rows]));
}

export function* deletePluginDataSteps(q: Q, name: string): Steps<number> {
  const { pluginRow: r, pluginPagePress: p, pluginHelperRun: h } = q.t;
  yield* lockPluginRowsSteps(q, name);
  yield* q.exec(q.orm.delete(p).where(eq(p.package, name)));
  yield* q.exec(q.orm.delete(h).where(eq(h.package, name)));
  const gone = yield* q.all(q.orm.delete(r).where(eq(r.package, name)).returning({ id: r.id }));
  return gone.length;
}
