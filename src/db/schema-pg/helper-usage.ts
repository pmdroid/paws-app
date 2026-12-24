import { bigint, index, pgTable, text } from "drizzle-orm/pg-core";
import { workspace } from "./workspace";

export const helperUsage = pgTable(
  "helper_usage",
  {
    id: text().primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    purpose: text().notNull(),
    provider: text().notNull(),
    model: text().notNull(),
    startedAt: bigint("started_at", { mode: "number" }).notNull(),
    activeUntil: bigint("active_until", { mode: "number" }),
    tokens: bigint({ mode: "number" }).notNull().default(0),
  },
  (t) => [index("helper_usage_month").on(t.workspaceId, t.startedAt)],
);
