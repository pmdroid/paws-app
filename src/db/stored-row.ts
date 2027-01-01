import { getTableColumns, getTableName } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { z } from "zod";
import { journalCaught } from "../journal";

const schemas = new WeakMap<PgTable, Map<string, z.ZodObject>>();

/* Invariant: Built from the table, so a new state column is checked without anything added here. */
function wordSchema(table: PgTable, only?: readonly string[]): z.ZodObject {
  const ofTable = schemas.get(table) ?? new Map<string, z.ZodObject>();
  schemas.set(table, ofTable);
  const cacheKey = only?.join() ?? "*";
  const built = ofTable.get(cacheKey);
  if (built) return built;
  const shape: Record<string, z.ZodType> = {};
  for (const [field, column] of Object.entries(getTableColumns(table))) {
    if (column.enumValues === undefined || (only && !only.includes(field))) continue;
    const word = z.enum(column.enumValues as [string, ...string[]]);
    shape[field] = column.notNull ? word : word.nullable();
  }
  const missing = only?.filter((field) => !(field in shape)) ?? [];
  if (missing.length > 0)
    throw new Error(`${getTableName(table)} has no word list for ${missing.join(", ")}`);
  const schema = z.object(shape);
  ofTable.set(cacheKey, schema);
  return schema;
}

export class StoredStateError extends Error {
  override readonly name = "StoredStateError";
  constructor(
    readonly table: string,
    readonly key: string,
    readonly words: readonly { column: string; word: string }[],
  ) {
    const found = words.map(({ column, word }) => `${column} ${word}`).join(", ");
    super(`${table} ${key} holds a word this Paws doesn't know: ${found}`);
  }
}

/* Invariant: Returns the row it was given. A word outside its column's list throws and is never replaced. */
export function storedRow<
  T extends PgTable,
  R extends { [K in keyof T["$inferSelect"]]?: unknown },
>(table: T, row: R, key: string | number, only?: readonly (keyof R & string)[]): R {
  const checked = wordSchema(table, only).safeParse(row);
  if (checked.success) return row;
  const columns = getTableColumns(table);
  throw new StoredStateError(
    getTableName(table),
    String(key),
    checked.error.issues.map(({ path }) => {
      const field = String(path[0]);
      const value = (row as Record<string, unknown>)[field];
      // Security: Only the word itself, cut short. Nothing else of the row goes into a message.
      const word = typeof value === "string" ? JSON.stringify(value.slice(0, 40)) : String(value);
      return { column: columns[field]!.name, word };
    }),
  );
}

const reported = new Set<string>();

/* Why: For lists where each row stands alone. A list that counts or decides over all rows uses `.map`, which throws. */
export function readableRows<Row, Item>(
  rows: readonly Row[],
  map: (row: Row) => Item,
  reader: string,
): Item[] {
  const items: Item[] = [];
  for (const row of rows) {
    try {
      items.push(map(row));
    } catch (error) {
      if (!(error instanceof StoredStateError)) throw error;
      if (reported.has(error.message)) continue;
      reported.add(error.message);
      journalCaught(error, `${reader}.skipStoredRow`, error.key);
    }
  }
  return items;
}
