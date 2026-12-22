import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

/** Mirrors the tables `createCommandStore` makes in the runner's `commands.db`. */
export const commandReceipt = sqliteTable("command_receipt", {
  id: text("id").primaryKey(),
  expiresAt: integer("expires_at").notNull(),
});

export const pendingCommand = sqliteTable("pending_command", {
  id: text("id")
    .primaryKey()
    .references(() => commandReceipt.id),
  payload: text("payload").notNull(),
  acknowledged: integer("acknowledged").notNull().default(0),
});

/** Nothing writes this any more. Upgraded runners can still hold rows, which `pruneRetired` drops. */
export const pendingRetroCommand = sqliteTable("pending_retro_command", {
  id: text("id")
    .primaryKey()
    .references(() => commandReceipt.id),
  payload: text("payload").notNull(),
  delivered: integer("delivered").notNull().default(0),
});

export const agentCredential = sqliteTable("agent_credential", {
  bindingId: text("binding_id").primaryKey(),
  accountId: text("account_id").notNull(),
  agent: text("agent").notNull(),
  version: integer("version").notNull(),
  digest: text("digest").notNull(),
  commands: text("commands").notNull(),
  upload: text("upload"),
  latest: text("latest"),
  files: text("files"),
});
