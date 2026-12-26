import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const commandReceipt = sqliteTable("command_receipt", {
  id: text("id").primaryKey(),
  expiresAt: integer("expires_at").notNull(),
});

// Security: Remember uncertainty across a restart without retaining sign-in contents.
export const credentialReturnHold = sqliteTable("credential_return_hold", {
  id: text("id").primaryKey(),
  executionId: text("execution_id").notNull(),
  bindingId: text("binding_id").notNull(),
  version: integer("version").notNull(),
});

export const supersededReturn = sqliteTable("superseded_return", {
  id: text("id")
    .primaryKey()
    .references(() => commandReceipt.id, { onDelete: "cascade" }),
});

export const pendingCommand = sqliteTable("pending_command", {
  id: text("id")
    .primaryKey()
    .references(() => commandReceipt.id),
  payload: text("payload").notNull(),
  acknowledged: integer("acknowledged").notNull().default(0),
});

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
