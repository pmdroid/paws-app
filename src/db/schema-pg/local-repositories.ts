import { sql } from "drizzle-orm";
import { bigint, check, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import type { LocalRepositoryId } from "../../core";
import { workspace } from "./workspace";

// Security: The one table that holds a folder's path. Work items keep only the ID.
export const localRepository = pgTable(
  "local_repository",
  {
    id: text().$type<LocalRepositoryId>().primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    name: text().notNull(),
    path: text().notNull(),
    branch: text().notNull(),
    registeredAt: bigint("registered_at", { mode: "number" }).notNull(),
    removedAt: bigint("removed_at", { mode: "number" }),
  },
  (table) => [
    check("local_repository_id", sql`id ~ '^local:[0-9A-HJKMNP-TV-Z]{26}$'`),
    uniqueIndex("local_repository_path")
      .on(table.path)
      .where(sql`removed_at IS NULL`),
    uniqueIndex("local_repository_name")
      .on(table.workspaceId, sql`lower(name)`)
      .where(sql`removed_at IS NULL`),
  ],
);
