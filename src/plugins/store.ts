import type { z } from "zod";
import type { JsonValue } from "./api";
import { valueSchema } from "./settings-schema";

declare const held: unique symbol;

/* Invariant: One named set of rows. Paws checks each row against `schema` before it saves it. */
export type Collection<V extends object = object> = Readonly<{
  name: string;
  version: number;
  schema: Readonly<Record<string, JsonValue>>;
  keepDays?: number;
  /* Why: Gets a row that an older version of the plugin saved. Null says that the row can't be converted, and the new version doesn't start. */
  convert?: (value: JsonValue, fromVersion: number) => object | null;
  readonly [held]?: V;
}>;

export type Row<V extends object = object> = Readonly<{
  key: string;
  value: V;
  revision: number;
  repository: string | null;
  itemIds: readonly string[];
  createdAt: number;
  updatedAt: number;
}>;

/* Invariant: `changed` means that somebody else saved the row first. It comes with the newer row, and nothing was written. */
export type Saved<V extends object = object> = Readonly<
  | { kind: "saved" | "exists" | "changed"; row: Row<V> }
  | { kind: "conflict" | "full" | "too_large" | "invalid" | "missing"; reason: string }
>;
export type Removed<V extends object = object> = Readonly<
  { kind: "removed" } | { kind: "changed"; row: Row<V> }
>;

export interface DataPart {
  get<V extends object>(from: Collection<V>, key: string): Promise<Row<V> | null>;
  /* Invariant: At most 100 rows, compared for equality only. `next` stays right while rows are added. */
  list<V extends object>(
    from: Collection<V>,
    where?: Partial<V>,
    page?: { after?: string; limit?: number },
  ): Promise<{ rows: readonly Row<V>[]; next: string | null }>;
  /* Why: `itemId` links the row to that work. An equal repeat adds only a missing link. */
  add<V extends object>(
    to: Collection<V>,
    key: string,
    value: V,
    itemId?: string,
  ): Promise<Saved<V>>;
  change<V extends object>(
    of: Collection<V>,
    key: string,
    revision: number,
    patch: Partial<V>,
    itemId?: string,
  ): Promise<Saved<V>>;
  remove<V extends object>(from: Collection<V>, key: string, revision: number): Promise<Removed<V>>;
}

export function collection<const S extends z.ZodObject>(about: {
  name: string;
  version: number;
  value: S;
  keepDays?: number;
  convert?: (value: JsonValue, fromVersion: number) => z.output<S> | null;
}): Collection<z.output<S>> {
  const { value, ...rest } = about;
  return Object.freeze({ ...rest, schema: valueSchema(value) });
}
