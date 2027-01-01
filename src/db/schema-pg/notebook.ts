import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
} from "drizzle-orm/pg-core";
import { tsvector } from "./types";

export const NOTEBOOK_TIERS = ["core", "episodic"] as const;
export type NotebookTier = (typeof NOTEBOOK_TIERS)[number];

export type NotebookMeta = {
  readonly tier: NotebookTier;
  readonly triggers: readonly string[];
  readonly scopeGlobs: readonly string[];
  readonly expiresAt: number | null;
  readonly expiresNote: string | null;
};

export const NOTEBOOK_SCOPE_KINDS = ["repository", "project", "channel", "user"] as const;
export type NotebookScopeKind = (typeof NOTEBOOK_SCOPE_KINDS)[number];

export const notebook = pgTable(
  "notebook",
  {
    workspaceId: text("workspace_id").notNull(),
    scopeKind: text("scope_kind", { enum: NOTEBOOK_SCOPE_KINDS }).notNull(),
    scopeId: text("scope_id").notNull(),
    revision: integer().notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.scopeKind, table.scopeId] }),
    check("notebook_scope_kind", sql`scope_kind IN ('repository', 'project', 'channel', 'user')`),
  ],
);

export const notebookEntry = pgTable(
  "notebook_entry",
  {
    id: text().primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    scopeKind: text("scope_kind", { enum: NOTEBOOK_SCOPE_KINDS }).notNull(),
    scopeId: text("scope_id").notNull(),
    body: text().notNull(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
    tier: text({ enum: NOTEBOOK_TIERS }).default("core").notNull(),
    triggers: jsonb().$type<readonly string[]>().default([]).notNull(),
    scopeGlobs: jsonb("scope_globs").$type<readonly string[]>().default([]).notNull(),
    expiresAt: bigint("expires_at", { mode: "number" }),
    expiresNote: text("expires_note"),
    search: tsvector().generatedAlwaysAs(
      sql`to_tsvector('simple', regexp_replace(body, '[[:punct:]]+', ' ', 'g'))`,
    ),
  },
  (table) => [
    index("notebook_entry_scope").on(table.workspaceId, table.scopeKind, table.scopeId, table.id),
    check("notebook_entry_tier", sql`tier IN ('core', 'episodic')`),
    index("notebook_entry_search_idx").using("gin", table.search),
    check(
      "notebook_entry_scope_kind",
      sql`${table.scopeKind} IN ('repository', 'project', 'channel', 'user')`,
    ),
  ],
);

export const notebookChange = pgTable(
  "notebook_change",
  {
    id: text().primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    scopeKind: text("scope_kind", { enum: NOTEBOOK_SCOPE_KINDS }).notNull(),
    scopeId: text("scope_id").notNull(),
    entryId: text("entry_id").notNull(),
    action: text().notNull(),
    before: text(),
    after: text(),
    beforeMeta: jsonb("before_meta").$type<Partial<NotebookMeta>>(),
    afterMeta: jsonb("after_meta").$type<Partial<NotebookMeta>>(),
    itemId: text("item_id"),
    actorId: text("actor_id"),
    at: bigint({ mode: "number" }).notNull(),
  },
  (table) => [
    check("notebook_change_action", sql`action IN ('add', 'patch', 'remove')`),
    index("notebook_change_scope").on(table.workspaceId, table.scopeKind, table.scopeId, table.id),
    check(
      "notebook_change_scope_kind",
      sql`${table.scopeKind} IN ('repository', 'project', 'channel', 'user')`,
    ),
  ],
);

export const NOTEBOOK_USE_KINDS = ["brief", "read"] as const;
export type NotebookUseKind = (typeof NOTEBOOK_USE_KINDS)[number];

export const notebookUse = pgTable(
  "notebook_use",
  {
    id: text().primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    itemId: text("item_id").notNull(),
    scopeKind: text("scope_kind", { enum: NOTEBOOK_SCOPE_KINDS }).notNull(),
    scopeId: text("scope_id").notNull(),
    kind: text({ enum: NOTEBOOK_USE_KINDS }).notNull(),
    entryIds: jsonb("entry_ids").$type<string[]>().notNull(),
    chars: integer().notNull(),
    at: bigint({ mode: "number" }).notNull(),
  },
  (table) => [
    check("notebook_use_kind", sql`kind IN ('brief', 'read')`),
    index("notebook_use_scope").on(table.workspaceId, table.scopeKind, table.scopeId, table.at),
    index("notebook_use_item").on(table.itemId),
    check(
      "notebook_use_scope_kind",
      sql`${table.scopeKind} IN ('repository', 'project', 'channel', 'user')`,
    ),
  ],
);

export const notebookMark = pgTable(
  "notebook_mark",
  {
    entryId: text("entry_id").notNull(),
    itemId: text("item_id").notNull(),
    workspaceId: text("workspace_id").notNull(),
    scopeKind: text("scope_kind", { enum: NOTEBOOK_SCOPE_KINDS }).notNull(),
    scopeId: text("scope_id").notNull(),
    verdict: text().notNull(),
    note: text(),
    at: bigint({ mode: "number" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.entryId, table.itemId] }),
    check("notebook_mark_verdict", sql`verdict IN ('useful', 'wrong')`),
    index("notebook_mark_scope").on(table.workspaceId, table.scopeKind, table.scopeId),
    check(
      "notebook_mark_scope_kind",
      sql`${table.scopeKind} IN ('repository', 'project', 'channel', 'user')`,
    ),
  ],
);
