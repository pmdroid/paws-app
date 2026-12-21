import { sql } from "drizzle-orm";
import { bigint, boolean, check, index, pgTable, text, unique } from "drizzle-orm/pg-core";
import { workspace } from "./workspace";

/**
 * Which path takes a workspace's Linear deliveries. `builtin` is the old Linear code, `watch` keeps
 * the old code acting and records what the Linear plugin would do, and `plugin` hands deliveries to
 * the Linear plugin. A workspace with no row uses the old code.
 */
export const linearPluginPath = pgTable(
  "linear_plugin_path",
  {
    workspaceId: text("workspace_id")
      .primaryKey()
      .references(() => workspace.id, { onDelete: "cascade" }),
    mode: text().notNull(),
    changedBy: text("changed_by"),
    changedAt: bigint("changed_at", { mode: "number" }).notNull(),
  },
  () => [check("linear_plugin_path_mode", sql`mode IN ('builtin', 'watch', 'plugin')`)],
);

/**
 * The path that took a Linear delivery, by the key that drops repeats. Both paths share it: a
 * redelivery goes back to the path that took the first copy, and a session stays on the path that
 * took its start, so flipping the switch in the middle of a session hands nothing to the other path.
 */
export const linearDeliveryRoute = pgTable(
  "linear_delivery_route",
  {
    dedupeKey: text("dedupe_key").primaryKey(),
    path: text().notNull(),
    workspaceId: text("workspace_id"),
    sessionId: text("session_id"),
    claimedAt: bigint("claimed_at", { mode: "number" }).notNull(),
  },
  (table) => [
    index("linear_delivery_route_session").on(table.sessionId),
    index("linear_delivery_route_claimed").on(table.claimedAt),
    check("linear_delivery_route_path", sql`path IN ('builtin', 'plugin')`),
  ],
);

/** In watch mode, what the old path did with a delivery and what the Linear plugin would have done. */
export const linearWatchRecord = pgTable(
  "linear_watch_record",
  {
    id: text().primaryKey(),
    workspaceId: text("workspace_id"),
    dedupeKey: text("dedupe_key").notNull(),
    deliveryId: text("delivery_id"),
    receivedAt: bigint("received_at", { mode: "number" }).notNull(),
    builtin: text().notNull(),
    plugin: text().notNull(),
    matches: boolean().notNull(),
    differences: text().notNull(),
  },
  (table) => [
    unique().on(table.dedupeKey),
    index("linear_watch_record_workspace").on(table.workspaceId, table.receivedAt),
  ],
);
