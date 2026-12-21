import { and, inArray, isNull, or, sql, type Column, type SQL } from "drizzle-orm";

/**
 * Work started in Paws with no source has no Linear session. The person's visible keys name it
 * by `item:<id>`, so the same list that holds their Linear sessions also holds this work.
 */
const NATIVE_ITEM_KEY = "item:";

export const nativeItemVisibilityKey = (itemId: string): string => `${NATIVE_ITEM_KEY}${itemId}`;

/** The item ids that `keys` grants as work with no source. */
export function nativeItemIds(keys: readonly string[]): string[] {
  return keys
    .filter((key) => key.startsWith(NATIVE_ITEM_KEY))
    .map((key) => key.slice(NATIVE_ITEM_KEY.length));
}

/** Whether the visible keys show this item: its Linear session, or its own key for work with no source. */
export function itemVisibleWith(
  item: { id: string; sessionKey: string | null },
  keys: readonly string[],
): boolean {
  return item.sessionKey === null
    ? keys.includes(nativeItemVisibilityKey(item.id))
    : keys.includes(item.sessionKey);
}

/** The SQL form of `itemVisibleWith` for a work item table. */
export function itemVisibleSql(
  item: { id: Column; sessionKey: Column },
  keys: readonly string[],
): SQL {
  const ids = nativeItemIds(keys);
  const sessions = keys.filter((key) => !key.startsWith(NATIVE_ITEM_KEY));
  const parts: SQL[] = [];
  if (sessions.length > 0) parts.push(inArray(item.sessionKey, sessions));
  if (ids.length > 0) parts.push(and(isNull(item.sessionKey), inArray(item.id, ids))!);
  return parts.length === 0 ? sql`false` : parts.length === 1 ? parts[0]! : or(...parts)!;
}
