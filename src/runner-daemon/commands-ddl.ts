import type { Database } from "bun:sqlite";

export function createCommandStore(db: Database, credentials = "main") {
  db.run(
    "CREATE TABLE IF NOT EXISTS command_receipt (id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL) STRICT",
  );
  db.run(
    "CREATE TABLE IF NOT EXISTS credential_return_hold (id TEXT PRIMARY KEY, execution_id TEXT NOT NULL, binding_id TEXT NOT NULL, version INTEGER NOT NULL) STRICT",
  );
  db.run(
    "CREATE TABLE IF NOT EXISTS superseded_return (id TEXT PRIMARY KEY REFERENCES command_receipt(id) ON DELETE CASCADE) STRICT",
  );
  db.run(
    "CREATE TABLE IF NOT EXISTS pending_command (id TEXT PRIMARY KEY REFERENCES command_receipt(id), payload TEXT NOT NULL, acknowledged INTEGER NOT NULL DEFAULT 0 CHECK(acknowledged IN (0,1,2))) STRICT",
  );
  db.run(
    "CREATE TABLE IF NOT EXISTS pending_retro_command (id TEXT PRIMARY KEY REFERENCES command_receipt(id), payload TEXT NOT NULL, delivered INTEGER NOT NULL DEFAULT 0 CHECK(delivered IN (0,1))) STRICT",
  );
  db.run(
    `CREATE TABLE IF NOT EXISTS ${credentials}.agent_credential (binding_id TEXT PRIMARY KEY, account_id TEXT NOT NULL, agent TEXT NOT NULL, version INTEGER NOT NULL, digest TEXT NOT NULL, commands TEXT NOT NULL, upload TEXT, latest TEXT, files TEXT) STRICT`,
  );
}
