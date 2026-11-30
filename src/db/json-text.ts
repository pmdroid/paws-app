import { sql, type AnyColumn, type SQL } from "drizzle-orm";

export function jsonText(column: AnyColumn): SQL<string> {
  return sql<string>`${column}::text`;
}

export function jsonField(column: AnyColumn, ...path: string[]): SQL<string | null> {
  const last = path.length - 1;
  const steps = path.map((key, index) => `${index === last ? "->>" : "->"}'${key}'`).join("");
  return sql`(${column}${sql.raw(steps)})`;
}

export function jsonFromText(text: string): SQL {
  return sql`${text}::text::jsonb`;
}
