import { sql } from "drizzle-orm";
import { bigint, check, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import type { LocalRepositoryId } from "../../core";
import { workItem } from "./items";
import { workspace, workspaceUser } from "./workspace";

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

/* Invariant: One row for each change that its owner decided to take. It is saved before Paws writes
 * to the folder, so after a crash Paws knows which branch to look for. `accepted_at` stays null
 * until Paws has read the branch back.
 */
export const localAcceptance = pgTable("local_acceptance", {
  itemId: text("item_id")
    .primaryKey()
    .references(() => workItem.id),
  repositoryId: text("repository_id")
    .$type<LocalRepositoryId>()
    .notNull()
    .references(() => localRepository.id),
  branch: text().notNull(),
  baseSha: text("base_sha").notNull(),
  headSha: text("head_sha").notNull(),
  acceptedBy: text("accepted_by")
    .notNull()
    .references(() => workspaceUser.id),
  requestedAt: bigint("requested_at", { mode: "number" }).notNull(),
  acceptedAt: bigint("accepted_at", { mode: "number" }),
});
