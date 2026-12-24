import { sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

type KeyColumns = {
  id: AnyPgColumn;
  pawsKey: AnyPgColumn;
  issueKey: AnyPgColumn;
  linearIdentifier: AnyPgColumn;
};

export function itemKeySql(table: KeyColumns) {
  return sql<string>`COALESCE(${table.pawsKey}, ${table.issueKey}, ${table.linearIdentifier}, ${table.id})`;
}

export function pawsSessionIdOf(linearSessionId: string): string {
  return linearSessionId;
}
