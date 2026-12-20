import { sql } from "drizzle-orm";
import { bigint, check, index, integer, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import { issueVm } from "./issue-vms";

/** A conservative billing reservation, not a provider invoice. It survives VM power/state changes. */
export const hetznerAllocation = pgTable(
  "hetzner_allocation",
  {
    vmId: text("vm_id")
      .primaryKey()
      .references(() => issueVm.id),
    generation: integer().notNull(),
    installationId: text("installation_id").notNull(),
    serverType: text("server_type").notNull(),
    location: text().notNull(),
    hourlyUsdMicros: bigint("hourly_usd_micros", { mode: "number" }).notNull(),
    startedAt: bigint("started_at", { mode: "number" }).notNull(),
    endedAt: bigint("ended_at", { mode: "number" }),
    serverId: text("server_id"),
    primaryIpv4Id: text("primary_ipv4_id"),
    primaryIpv6Id: text("primary_ipv6_id"),
    cleanup: text(),
  },
  (t) => [
    // One in-flight or active paid canary per installation, including ambiguous creates.
    uniqueIndex("hetzner_allocation_open_installation")
      .on(t.installationId)
      .where(sql`ended_at IS NULL`),
    index("hetzner_allocation_started").on(t.startedAt),
    check("hetzner_allocation_rate", sql`hourly_usd_micros > 0`),
    check("hetzner_allocation_end", sql`ended_at IS NULL OR ended_at >= started_at`),
    check(
      "hetzner_allocation_cleanup",
      sql`(ended_at IS NULL AND cleanup IS NULL) OR (ended_at IS NOT NULL AND cleanup IS NOT NULL AND cleanup IN ('deleted','not_allocated'))`,
    ),
    check(
      "hetzner_allocation_inventory",
      sql`(server_id IS NULL AND primary_ipv4_id IS NULL AND primary_ipv6_id IS NULL) OR (server_id IS NOT NULL AND primary_ipv4_id IS NOT NULL AND primary_ipv6_id IS NOT NULL)`,
    ),
  ],
);
