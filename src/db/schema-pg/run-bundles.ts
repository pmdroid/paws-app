import { RUN_BUNDLE_KINDS } from "../../runner-protocol";
import { bigint, check, index, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import type { RunPublication } from "../../runner-protocol";
import { jsonb } from "./types";
import { run, workItem } from "./items";
import { workspace } from "./workspace";

export const RUN_BUNDLE_STATUSES = ["uploading", "ready", "discarded"] as const;
export type RunBundleStatus = (typeof RUN_BUNDLE_STATUSES)[number];

export const runBundle = pgTable(
  "run_bundle",
  {
    id: text().primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    repository: text().notNull(),
    runId: text("run_id").references(() => run.id),
    itemId: text("item_id")
      .notNull()
      .references(() => workItem.id),
    commandId: text("command_id").notNull(),
    generation: bigint({ mode: "number" }),
    kind: text({ enum: RUN_BUNDLE_KINDS }).notNull(),
    sequence: bigint({ mode: "number" }).notNull(),
    status: text({ enum: RUN_BUNDLE_STATUSES }).default("uploading").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).default(0).notNull(),
    storedBytes: bigint("stored_bytes", { mode: "number" }).default(0).notNull(),
    reservedAt: bigint("reserved_at", { mode: "number" }).notNull(),
    sha256: text(),
    baseSha: text("base_sha"),
    candidateSha: text("candidate_sha"),
    expectedHead: text("expected_head"),
    outcome: jsonb(),
    publication: jsonb().$type<RunPublication>(),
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
    uniqueIndex("run_bundle_rebase_key")
      .on(table.commandId, table.sequence)
      .where(sql`kind = 'rebase'`),
    index("run_bundle_status_idx").on(table.status),
    check("run_bundle_check_1", sql`kind IN ('candidate','checkpoint','failed_run','rebase')`),
    check("run_bundle_check_2", sql`status IN ('uploading','ready','discarded')`),
    check(
      "run_bundle_check_3",
      sql`(kind = 'rebase') = (run_id IS NULL) AND (kind = 'rebase') = (generation IS NULL)`,
    ),
  ],
);
