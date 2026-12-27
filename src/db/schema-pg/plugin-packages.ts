import { bigint, customType, index, pgTable, primaryKey, text } from "drizzle-orm/pg-core";
import { jsonb } from "./types";

const bytes = customType<{ data: Uint8Array<ArrayBuffer>; driverData: Uint8Array }>({
  dataType: () => "bytea",
  toDriver: (value) => Buffer.from(value),
  fromDriver: (value) => new Uint8Array(value),
});

export const pluginPackage = pgTable(
  "plugin_package",
  {
    package: text().notNull(),
    version: text().notNull(),
    kind: text().notNull(),
    pluginId: text("plugin_id").notNull(),
    /* Security: Where the package came from. A file's name proves nothing about who made it. */
    source: text().$type<"npm" | "file" | "clone">().notNull().default("npm"),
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
  ],
);
