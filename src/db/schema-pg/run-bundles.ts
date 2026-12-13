import { bigint, check, index, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { jsonb } from "./types";
import { run, workItem } from "./items";
import { workspace } from "./workspace";

export const runBundle = pgTable(
  "run_bundle",
  {
    id: text().primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    repository: text().notNull(),
    runId: text("run_id")
      .notNull()
      .references(() => run.id),
    itemId: text("item_id")
      .notNull()
      .references(() => workItem.id),
    commandId: text("command_id").notNull(),
    runnerId: text("runner_id").notNull(),
    generation: bigint({ mode: "number" }).notNull(),
    kind: text().$type<"candidate" | "checkpoint">().notNull(),
    sequence: bigint({ mode: "number" }).notNull(),
    status: text().$type<"uploading" | "ready" | "discarded">().default("uploading").notNull(),
    /** Bytes reserved for upload; ahead of `storedBytes` while a chunk write is in flight. */
    sizeBytes: bigint("size_bytes", { mode: "number" }).default(0).notNull(),
    storedBytes: bigint("stored_bytes", { mode: "number" }).default(0).notNull(),
    reservedAt: bigint("reserved_at", { mode: "number" }).notNull(),
    sha256: text(),
    baseSha: text("base_sha"),
    candidateSha: text("candidate_sha"),
    expectedHead: text("expected_head"),
    outcome: jsonb(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    readyAt: bigint("ready_at", { mode: "number" }),
  },
  (table) => [
    uniqueIndex("run_bundle_address_key").on(
      table.runId,
      table.generation,
      table.kind,
      table.sequence,
    ),
    index("run_bundle_item_id_idx").on(table.itemId, table.kind),
    index("run_bundle_status_idx").on(table.status),
    check("run_bundle_check_1", sql`kind IN ('candidate','checkpoint')`),
    check("run_bundle_check_2", sql`status IN ('uploading','ready','discarded')`),
  ],
);
