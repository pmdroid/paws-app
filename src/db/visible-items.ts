import type { Q } from "./db";
import { and, inArray, isNull, or, sql, type Column, type SQL } from "drizzle-orm";

/* Why: Work started in Paws with no source has no Linear session. The person's visible keys name it by `item:<id>`, so the same list that holds their Linear sessions also holds this work. */
const NATIVE_ITEM_KEY = "item:";

export const nativeItemVisibilityKey = (itemId: string): string => `${NATIVE_ITEM_KEY}${itemId}`;

export function nativeItemIds(keys: readonly string[]): string[] {
  return keys
    .filter((key) => key.startsWith(NATIVE_ITEM_KEY))
    .map((key) => key.slice(NATIVE_ITEM_KEY.length));
}

export function itemVisibleWith(
  item: { id: string; sessionKey: string | null },
  keys: readonly string[],
): boolean {
  return item.sessionKey === null
    ? keys.includes(nativeItemVisibilityKey(item.id))
    : keys.includes(item.sessionKey);
}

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

export function* visibleSourceIdsSteps(q: Q, ids: readonly string[], keys: readonly string[]) {
  if (!ids.length || !keys.length) return new Set<string>();
  const t = q.t.workItem;
  const rows = yield* q.all(
    q.orm
      .select({ id: t.id })
      .from(t)
      .where(and(inArray(t.id, [...ids]), itemVisibleSql(t, keys))),
  );
  return new Set(rows.map((row) => row.id));
}
