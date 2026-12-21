import { sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

/** The columns an item's display key is read from. */
type KeyColumns = {
  id: AnyPgColumn;
  pawsKey: AnyPgColumn;
  issueKey: AnyPgColumn;
  linearIdentifier: AnyPgColumn;
};

/**
 * The item's key as SQL: the Paws key of work that has no issue, its issue key, the legacy
 * Linear identifier, or the item id for older work that has none of these.
 */
export function itemKeySql(table: KeyColumns) {
  return sql<string>`COALESCE(${table.pawsKey}, ${table.issueKey}, ${table.linearIdentifier}, ${table.id})`;
}

/**
 * The Paws session id of work bound to a Linear agent session. The Paws session takes the
 * Linear session's id as its value, so questions and conversations stored under that id keep
 * resolving; work with no outside session gets a fresh id when it is stored.
 */
export function pawsSessionIdOf(linearSessionId: string): string {
  return linearSessionId;
}
