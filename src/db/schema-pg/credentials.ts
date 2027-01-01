import { bigint, check, pgTable, primaryKey, text } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

const CREDENTIAL_KINDS = ["linear", "slack"] as const;

export const credential = pgTable(
  "credential",
  {
    kind: text({ enum: CREDENTIAL_KINDS }).notNull(),
    workspace: text().notNull(),
    ciphertext: text().notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.kind, table.workspace], name: "credential_kind_workspace_pk" }),
    check(
      "credential_kind",
      sql`kind IN (${sql.raw(CREDENTIAL_KINDS.map((kind) => `'${kind}'`).join(", "))})`,
    ),
  ],
);

export const secret = pgTable("secret", {
  name: text().primaryKey(),
  ciphertext: text().notNull(),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  version: bigint({ mode: "number" }).notNull().default(1),
});
