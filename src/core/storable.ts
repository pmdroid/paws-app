/* Why: Postgres can't keep a null character or half a character in JSON, and a cut can leave half of an emoji. */
export const storable = (text: string, most = text.length): string =>
  text.replaceAll("\0", "").slice(0, most).toWellFormed();

/* Invariant: Changes every text in a JSON value, also the names in it. */
export function mapText<T>(value: T, change: (text: string) => string): T {
  if (typeof value === "string") return change(value) as T;
  if (Array.isArray(value)) return value.map((one) => mapText(one, change)) as T;
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, one]) => [change(name), mapText(one, change)]),
  ) as T;
}
export const storableJson = <T>(value: T): T => mapText(value, (text) => storable(text));
