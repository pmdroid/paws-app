import { PLUGIN_KINDS } from "../../core";
import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  customType,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { workItem } from "./items";
import { jsonb } from "./types";
import { workspace, workspaceUser } from "./workspace";

const bytes = customType<{ data: Uint8Array<ArrayBuffer>; driverData: Uint8Array }>({
  dataType: () => "bytea",
  toDriver: (value) => Buffer.from(value),
  fromDriver: (value) => new Uint8Array(value),
});

export const PLUGIN_PACKAGE_KINDS = [...PLUGIN_KINDS, "event-source"] as const;
export type PluginPackageKind = (typeof PLUGIN_PACKAGE_KINDS)[number];
export const PLUGIN_PACKAGE_SOURCES = ["npm", "file", "clone"] as const;
export type PluginPackageSource = (typeof PLUGIN_PACKAGE_SOURCES)[number];

export const pluginPackage = pgTable(
  "plugin_package",
  {
    package: text().notNull(),
    version: text().notNull(),
    kind: text({ enum: PLUGIN_PACKAGE_KINDS }).notNull(),
    pluginId: text("plugin_id").notNull(),
    /* Security: Where the package came from. A file's name proves nothing about who made it. */
    source: text({ enum: PLUGIN_PACKAGE_SOURCES }).notNull().default("npm"),
    manifest: jsonb().notNull(),
    integrity: text().notNull(),
    sha256: text().notNull(),
    code: bytes().notNull(),
    installedBy: text("installed_by").notNull(),
    installedAt: bigint("installed_at", { mode: "number" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.package, table.version] }),
    index("plugin_package_plugin").on(table.kind, table.pluginId),
    check(
      "plugin_package_kind",
      sql`${table.kind} IN ('stage', 'vm-provider', 'network', 'issue-provider', 'agent-provider', 'code-host', 'connected-app', 'language', 'exporter', 'agent-tool', 'secrets-provider', 'inference-provider', 'model-catalog', 'extension', 'event-source')`,
    ),
    check("plugin_package_source", sql`${table.source} IN ('npm', 'file', 'clone')`),
  ],
);

/* Invariant: One row that a plugin keeps. The package is part of its key, so another package with the same plugin ID never gets it. */
export const pluginRow = pgTable(
  "plugin_row",
  {
    id: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    package: text().notNull(),
    plugin: text().notNull(),
    collection: text().notNull(),
    /* Security: The repository that the row is about, set by Paws and never by the plugin. Empty without one. */
    scope: text().notNull().default(""),
    rowKey: text("row_key").notNull(),
    version: integer().notNull(),
    value: jsonb().notNull(),
    /* Invariant: The hash of what was first added, so an equal repeat is known after later changes. */
    addedHash: text("added_hash").notNull(),
    revision: integer().notNull().default(1),
    /* Invariant: The row for the plugin's next version. It takes the place of `value` only when all rows have one. */
    nextValue: jsonb("next_value"),
    nextVersion: integer("next_version"),
    imported: integer().notNull().default(0),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (table) => [
    uniqueIndex("plugin_row_key").on(
      table.workspaceId,
      table.package,
      table.plugin,
      table.collection,
      table.scope,
      table.rowKey,
    ),
    index("plugin_row_expiry").on(table.package, table.plugin, table.collection, table.updatedAt),
    check("plugin_row_imported", sql`imported IN (0,1)`),
    check("plugin_row_next", sql`(next_value IS NULL) = (next_version IS NULL)`),
  ],
);

export const pluginRowItem = pgTable(
  "plugin_row_item",
  {
    rowId: bigint("row_id", { mode: "number" })
      .notNull()
      .references(() => pluginRow.id, { onDelete: "cascade" }),
    itemId: text("item_id")
      .notNull()
      .references(() => workItem.id, { onDelete: "cascade" }),
  },
  (table) => [
    primaryKey({ columns: [table.rowId, table.itemId] }),
    index("plugin_row_item_item").on(table.itemId),
  ],
);

/* Invariant: One press of a button on a plugin's page. The browser makes the ID, so a second click and a retry act once. */
export const pluginPagePress = pgTable(
  "plugin_page_press",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    id: text().notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => workspaceUser.id),
    package: text().notNull(),
    plugin: text().notNull(),
    button: text().notNull(),
    rowId: bigint("row_id", { mode: "number" }).notNull(),
    requestHash: text("request_hash").notNull(),
    /* Invariant: Null until the plugin answered. A press that stays null broke off, and nobody knows what it did. */
    result: jsonb(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.id] }),
    index("plugin_page_press_row").on(table.rowId, table.createdAt),
    index("plugin_page_press_created").on(table.createdAt),
  ],
);

/* Invariant: One run of a plugin's helper model for one row as it was then. It never holds the row's text or the answer. */
export const pluginHelperRun = pgTable(
  "plugin_helper_run",
  {
    id: text().primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    package: text().notNull(),
    plugin: text().notNull(),
    /* Why: No foreign key, so a plugin can't get more runs a day by removing its rows. */
    rowId: bigint("row_id", { mode: "number" }).notNull(),
    revision: integer().notNull(),
    state: text({ enum: ["queued", "running", "done", "stopped"] }).notNull(),
    reason: text(),
    tokens: integer().default(0).notNull(),
    /* Why: Null when a limit or a switch stopped the run before it began. */
    jobId: bigint("job_id", { mode: "number" }),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    endedAt: bigint("ended_at", { mode: "number" }),
  },
  (table) => [
    index("plugin_helper_run_row").on(table.rowId, table.createdAt),
    index("plugin_helper_run_day").on(
      table.workspaceId,
      table.package,
      table.plugin,
      table.createdAt,
    ),
    index("plugin_helper_run_created").on(table.createdAt),
    check("plugin_helper_run_state", sql`state IN ('queued','running','done','stopped')`),
  ],
);

/* Invariant: One call of a tool that changes something. The start is saved before the call and the answer after it. */
export const pluginCall = pgTable(
  "plugin_call",
  {
    key: text().primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    plugin: text().notNull(),
    tool: text().notNull(),
    itemId: text("item_id")
      .notNull()
      .references(() => workItem.id, { onDelete: "cascade" }),
    answer: jsonb(),
    startedAt: bigint("started_at", { mode: "number" }).notNull(),
    endedAt: bigint("ended_at", { mode: "number" }),
  },
  (table) => [index("plugin_call_item").on(table.itemId)],
);

/* Invariant: One issue that a plugin asked for. The claim is saved before the tracker is called, so a lost answer never leads to a second issue. */
export const pluginIssue = pgTable(
  "plugin_issue",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    package: text().notNull(),
    plugin: text().notNull(),
    key: text().notNull(),
    requestId: text("request_id").notNull(),
    contentHash: text("content_hash").notNull(),
    provider: text().notNull(),
    itemId: text("item_id").references(() => workItem.id, { onDelete: "set null" }),
    state: text({ enum: ["claimed", "created", "uncertain"] }).notNull(),
    lockedUntil: bigint("locked_until", { mode: "number" }),
    issueKey: text("issue_key"),
    issueUrl: text("issue_url"),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.package, table.plugin, table.key] }),
    uniqueIndex("plugin_issue_request").on(table.requestId),
    index("plugin_issue_day").on(table.workspaceId, table.package, table.plugin, table.createdAt),
    index("plugin_issue_item").on(table.itemId),
    check("plugin_issue_state", sql`state IN ('claimed','created','uncertain')`),
    check(
      "plugin_issue_address",
      sql`state <> 'created' OR (issue_key IS NOT NULL AND issue_url IS NOT NULL)`,
    ),
  ],
);
