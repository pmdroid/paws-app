import { itemKeySql } from "./item-key";
import {
  and,
  asc,
  count,
  desc,
  eq,
  getTableColumns,
  gt,
  gte,
  inArray,
  isNull,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import type { Q, Steps } from "./db";
import type {
  notebookChange,
  notebookEntry,
  notebookMark,
  NotebookMeta,
  NotebookTier,
  notebookUse,
} from "./schema-pg";
import { ulid } from "../core";

export type NotebookScopeKind = "repository" | "project" | "channel" | "user";

export type NotebookScope = {
  readonly workspaceId: string;
  readonly kind: NotebookScopeKind;
  readonly id: string;
};

export type { NotebookMeta, NotebookTier };

export type NotebookEntryRow = Omit<typeof notebookEntry.$inferSelect, "search">;

export type NotebookMatchRow = NotebookEntryRow & {
  readonly relevance: number;
  readonly everyWord: boolean;
};

export type NotebookChangeRow = Omit<typeof notebookChange.$inferSelect, "action"> & {
  action: "add" | "patch" | "remove";
};

export type NotebookWrite =
  | {
      readonly action: "add";
      readonly entryId?: string;
      readonly body: string;
      readonly meta: NotebookMeta;
    }
  | {
      readonly action: "patch";
      readonly entryId: string;
      readonly before: string;
      readonly beforeMeta: NotebookMeta;
      readonly body: string;
      readonly meta: NotebookMeta;
    }
  | {
      readonly action: "remove";
      readonly entryId: string;
      readonly before: string;
      readonly beforeMeta: NotebookMeta;
    };

type ScopeColumns = { workspaceId: PgColumn; scopeKind: PgColumn; scopeId: PgColumn };

function scoped(table: ScopeColumns, scope: NotebookScope, more?: SQL) {
  return and(
    eq(table.workspaceId, scope.workspaceId),
    eq(table.scopeKind, scope.kind),
    eq(table.scopeId, scope.id),
    more,
  );
}

function columns(scope: NotebookScope) {
  return { workspaceId: scope.workspaceId, scopeKind: scope.kind, scopeId: scope.id };
}

const unexpired = (table: { expiresAt: PgColumn }, now: number) =>
  or(isNull(table.expiresAt), gt(table.expiresAt, now));

function entryColumns(q: Q) {
  const { search: _search, ...entry } = getTableColumns(q.t.notebookEntry);
  return entry;
}

export function* lockNotebookSteps(q: Q, scope: NotebookScope, now: number): Steps<void> {
  const { notebook } = q.t;
  yield* q.exec(
    q.orm
      .insert(notebook)
      .values({ ...columns(scope), revision: 0, updatedAt: now })
      .onConflictDoNothing(),
  );
  yield* q.all(
    q.orm
      .select({ revision: notebook.revision })
      .from(notebook)
      .where(scoped(notebook, scope))
      .for("update"),
  );
}

export function* notebookStateSteps(
  q: Q,
  scope: NotebookScope,
): Steps<{ revision: number; entries: NotebookEntryRow[] }> {
  const { notebook, notebookEntry: entry } = q.t;
  const row = yield* q.one(
    q.orm.select({ revision: notebook.revision }).from(notebook).where(scoped(notebook, scope)),
  );
  const entries = yield* q.all(
    q.orm.select(entryColumns(q)).from(entry).where(scoped(entry, scope)).orderBy(asc(entry.id)),
  );
  return { revision: row?.revision ?? 0, entries };
}

/* Invariant: Words hold only letters, marks and digits. Anything else could break the tsquery
   syntax, and the stored search text has no punctuation either. */
export function* searchNotebookSteps(
  q: Q,
  scope: NotebookScope,
  words: readonly string[],
  now: number,
): Steps<NotebookMatchRow[]> {
  if (words.length === 0) return [];
  const { notebookEntry: entry } = q.t;
  const terms = words.map((word) => `'${word}':*`);
  const any = sql`to_tsquery('simple', ${terms.join(" | ")})`;
  const every = sql`to_tsquery('simple', ${terms.join(" & ")})`;
  return yield* q.all(
    q.orm
      .select({
        ...entryColumns(q),
        relevance: sql<number>`ts_rank(${entry.search}, ${any})`.mapWith(Number),
        everyWord: sql<boolean>`${entry.search} @@ ${every}`,
      })
      .from(entry)
      .where(scoped(entry, scope, and(sql`${entry.search} @@ ${any}`, unexpired(entry, now))))
      .orderBy(asc(entry.id)),
  );
}

export function* notebookChangesSteps(
  q: Q,
  scope: NotebookScope,
  query: { readonly limit: number } | { readonly id: string },
): Steps<NotebookChangeRow[]> {
  const { notebookChange: change } = q.t;
  const select = q.orm.select().from(change);
  const rows =
    "id" in query
      ? yield* q.all(select.where(scoped(change, scope, eq(change.id, query.id))))
      : yield* q.all(
          select.where(scoped(change, scope)).orderBy(desc(change.id)).limit(query.limit),
        );
  return rows as NotebookChangeRow[];
}

export type NotebookOrigin = { readonly itemId: string } | { readonly actorId: string };

/* Why: Every change, oldest first, of each entry that this issue or person ever changed here. */
export function* notebookLineageSteps(
  q: Q,
  scope: NotebookScope,
  origin: NotebookOrigin,
): Steps<NotebookChangeRow[]> {
  const { notebookChange: change } = q.t;
  const by =
    "itemId" in origin ? eq(change.itemId, origin.itemId) : eq(change.actorId, origin.actorId);
  const touched = q.orm
    .select({ entryId: change.entryId })
    .from(change)
    .where(scoped(change, scope, by));
  const rows = yield* q.all(
    q.orm
      .select()
      .from(change)
      .where(scoped(change, scope, inArray(change.entryId, touched)))
      .orderBy(asc(change.id)),
  );
  return rows as NotebookChangeRow[];
}

export function* notebookOriginsSteps(
  q: Q,
  scope: NotebookScope,
): Steps<{ itemIds: string[]; actorIds: string[] }> {
  const { notebookChange: change } = q.t;
  const rows = yield* q.all(
    q.orm
      .selectDistinct({ itemId: change.itemId, actorId: change.actorId })
      .from(change)
      .where(scoped(change, scope)),
  );
  return {
    itemIds: [...new Set(rows.flatMap(({ itemId }) => itemId ?? []))],
    actorIds: [...new Set(rows.flatMap(({ actorId }) => actorId ?? []))],
  };
}

export function* notebookChangeCountsSteps(q: Q, scope: NotebookScope): Steps<Map<string, number>> {
  const { notebookChange: change } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ entryId: change.entryId, changes: count() })
      .from(change)
      .where(scoped(change, scope))
      .groupBy(change.entryId),
  );
  return new Map(rows.map(({ entryId, changes }) => [entryId, changes]));
}

export function* writeNotebookSteps(
  q: Q,
  scope: NotebookScope,
  input: {
    readonly writes: readonly NotebookWrite[];
    readonly itemId: string | null;
    readonly actorId: string | null;
    readonly now: number;
  },
): Steps<NotebookChangeRow[]> {
  const { notebook, notebookEntry: entry, notebookChange } = q.t;
  const { now, itemId, actorId } = input;
  const ids = input.writes.map(() => ulid(now)).sort();
  const entryIds = input.writes.map(() => ulid(now)).sort();
  const changes: NotebookChangeRow[] = [];
  const at = { ...columns(scope), itemId, actorId, at: now };
  for (const [index, write] of input.writes.entries()) {
    const entryId = write.action === "add" ? (write.entryId ?? entryIds[index]!) : write.entryId;
    const where = scoped(entry, scope, eq(entry.id, entryId));
    if (write.action === "add")
      yield* q.exec(
        q.orm.insert(entry).values({
          ...columns(scope),
          id: entryId,
          body: write.body,
          ...write.meta,
          createdAt: now,
          updatedAt: now,
        }),
      );
    else if (write.action === "patch")
      yield* q.exec(
        q.orm
          .update(entry)
          .set({ body: write.body, ...write.meta, updatedAt: now })
          .where(where),
      );
    else yield* q.exec(q.orm.delete(entry).where(where));
    changes.push({
      id: ids[index]!,
      entryId,
      action: write.action,
      before: write.action === "add" ? null : write.before,
      after: write.action === "remove" ? null : write.body,
      beforeMeta: write.action === "add" ? null : write.beforeMeta,
      afterMeta: write.action === "remove" ? null : write.meta,
      ...at,
    });
  }
  yield* q.exec(q.orm.insert(notebookChange).values(changes));
  yield* q.exec(
    q.orm
      .update(notebook)
      .set({ revision: sql`${notebook.revision} + 1`, updatedAt: now })
      .where(scoped(notebook, scope)),
  );
  return changes;
}

export function* workspaceNotebooksSteps(
  q: Q,
  workspaceId: string,
  now: number,
): Steps<{ kind: NotebookScopeKind; id: string; size: number }[]> {
  const { notebook, notebookEntry: entry } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ kind: notebook.scopeKind, id: notebook.scopeId })
      .from(notebook)
      .where(eq(notebook.workspaceId, workspaceId))
      .orderBy(asc(notebook.scopeKind), asc(notebook.scopeId)),
  );
  const bodies = yield* q.all(
    q.orm
      .select({ kind: entry.scopeKind, id: entry.scopeId, body: entry.body })
      .from(entry)
      .where(
        and(eq(entry.workspaceId, workspaceId), eq(entry.tier, "core"), unexpired(entry, now)),
      ),
  );
  const sizes = new Map<string, number>();
  for (const row of bodies) {
    const key = `${row.kind}:${row.id}`;
    sizes.set(key, (sizes.get(key) ?? 0) + row.body.length);
  }
  return rows.map((row) => ({
    kind: row.kind as NotebookScopeKind,
    id: row.id,
    size: sizes.get(`${row.kind}:${row.id}`) ?? 0,
  }));
}

export function* workItemProjectsSteps(
  q: Q,
  projectIds: readonly string[],
): Steps<{ id: string; name: string | null }[]> {
  if (projectIds.length === 0) return [];
  const { workItem } = q.t;
  const rows = yield* q.all(
    q.orm
      .selectDistinct({ id: workItem.projectId, name: workItem.projectName })
      .from(workItem)
      .where(inArray(workItem.projectId, [...projectIds])),
  );
  return rows.flatMap((row) => (row.id === null ? [] : [{ id: row.id, name: row.name }]));
}

export function* notebookChangeLabelsSteps(
  q: Q,
  input: { readonly actorIds: string[]; readonly itemIds: string[] },
): Steps<{ actors: Map<string, string>; items: Map<string, string> }> {
  const { workspaceUser: user, workItem: item } = q.t;
  const actors = input.actorIds.length
    ? yield* q.all(q.orm.select().from(user).where(inArray(user.id, input.actorIds)))
    : [];
  const items = input.itemIds.length
    ? yield* q.all(
        q.orm
          .select({ id: item.id, linearIdentifier: itemKeySql(item) })
          .from(item)
          .where(inArray(item.id, input.itemIds)),
      )
    : [];
  return {
    actors: new Map(actors.map((row) => [row.id, row.name])),
    items: new Map(items.map((row) => [row.id, row.linearIdentifier])),
  };
}

export type NotebookUseRow = Omit<typeof notebookUse.$inferSelect, "kind"> & {
  kind: "brief" | "read";
};

export function* recordNotebookUseSteps(
  q: Q,
  scope: NotebookScope,
  use: {
    readonly itemId: string;
    readonly kind: NotebookUseRow["kind"];
    readonly entryIds: readonly string[];
    readonly chars: number;
    readonly now: number;
  },
): Steps<NotebookUseRow | null> {
  const { notebookUse: table } = q.t;
  const entryIds = [...use.entryIds];
  if (use.kind === "brief") {
    const last = yield* q.one(
      q.orm
        .select({ entryIds: table.entryIds })
        .from(table)
        .where(scoped(table, scope, and(eq(table.itemId, use.itemId), eq(table.kind, "brief"))))
        .orderBy(desc(table.at), desc(table.id))
        .limit(1),
    );
    if (last && Bun.deepEquals(last.entryIds, entryIds)) return null;
  }
  const row: NotebookUseRow = {
    id: ulid(use.now),
    ...columns(scope),
    itemId: use.itemId,
    kind: use.kind,
    entryIds,
    chars: use.chars,
    at: use.now,
  };
  yield* q.exec(q.orm.insert(table).values(row));
  return row;
}

export type NotebookMarkRow = Omit<typeof notebookMark.$inferSelect, "verdict"> & {
  verdict: "useful" | "wrong";
};

export function* putNotebookMarksSteps(
  q: Q,
  scope: NotebookScope,
  marks: readonly Pick<NotebookMarkRow, "entryId" | "itemId" | "verdict" | "note" | "at">[],
): Steps<void> {
  if (marks.length === 0) return;
  const { notebookMark: table } = q.t;
  yield* q.exec(
    q.orm
      .insert(table)
      .values(marks.map((mark) => ({ ...mark, ...columns(scope) })))
      .onConflictDoUpdate({
        target: [table.entryId, table.itemId],
        set: {
          ...columns(scope),
          verdict: sql`excluded.verdict`,
          note: sql`excluded.note`,
          at: sql`excluded.at`,
        },
      }),
  );
}

export function* notebookMarkCountsSteps(
  q: Q,
  scope: NotebookScope,
): Steps<Map<string, { useful: number; wrong: number }>> {
  const { notebookMark: table } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ entryId: table.entryId, verdict: table.verdict, marks: count() })
      .from(table)
      .where(scoped(table, scope))
      .groupBy(table.entryId, table.verdict),
  );
  const counts = new Map<string, { useful: number; wrong: number }>();
  for (const { entryId, verdict, marks } of rows) {
    const entry = counts.get(entryId) ?? { useful: 0, wrong: 0 };
    if (verdict === "useful" || verdict === "wrong") entry[verdict] = marks;
    counts.set(entryId, entry);
  }
  return counts;
}

/* Why: What this issue did with notebooks since a time, and the entries it saw and hasn't judged. */
export function* notebookActivitySteps(
  q: Q,
  itemId: string,
  since: number,
): Steps<{ wrote: boolean; shown: string[] }> {
  const { notebookChange: changes, notebookMark: marks, notebookUse: uses } = q.t;
  const changed = yield* q.one(
    q.orm
      .select({ id: changes.id })
      .from(changes)
      .where(and(eq(changes.itemId, itemId), gte(changes.at, since)))
      .limit(1),
  );
  const marked = yield* q.all(
    q.orm
      .select({ entryId: marks.entryId, at: marks.at })
      .from(marks)
      .where(eq(marks.itemId, itemId)),
  );
  const seen = yield* q.all(
    q.orm.select({ entryIds: uses.entryIds }).from(uses).where(eq(uses.itemId, itemId)),
  );
  const judged = new Set(marked.map(({ entryId }) => entryId));
  return {
    wrote: changed !== undefined || marked.some(({ at }) => at >= since),
    shown: [...new Set(seen.flatMap(({ entryIds }) => entryIds))].filter((id) => !judged.has(id)),
  };
}
