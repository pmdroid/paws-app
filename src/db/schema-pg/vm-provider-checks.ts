import { bigint, check, pgTable, text } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { jsonb } from "./types";

export const VM_PROVIDER_CHECK_STATES = ["working", "limited", "rejected", "unreachable"] as const;
export type VmProviderCheckState = (typeof VM_PROVIDER_CHECK_STATES)[number];

export const vmProviderCheck = pgTable(
  "vm_provider_check",
  {
    name: text().primaryKey(),
    state: text({ enum: VM_PROVIDER_CHECK_STATES }).notNull(),
    message: text().notNull(),
    facts: jsonb().notNull(),
    checkedAt: bigint("checked_at", { mode: "number" }).notNull(),
    lastWorkingAt: bigint("last_working_at", { mode: "number" }),
  },
  () => [
    check("vm_provider_check_state", sql`state IN ('working','limited','rejected','unreachable')`),
  ],
);
