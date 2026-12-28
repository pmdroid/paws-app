/* Why: Says that "opus" is a family and this model is its version 4.6, written [4, 6]. */
export type ModelFamily = Readonly<{ family: string; version: readonly number[] }>;

const plainName = (model: string) =>
  model
    .trim()
    .toLowerCase()
    .replace(/^.*\//, "")
    .replace(/\[1m\]$/, "")
    .replace(/:[a-z][a-z0-9-]*$/, "")
    .replaceAll(/[.:]/g, "-")
    .replace(/-(?:fast|free)$/, "")
    .replace(/[-@](?:latest|\d{4}|\d{8}|\d{4}-\d{2}-\d{2})$/, "");

/* Invariant: When it can't tell, it says "same", so a review never counts as independent by mistake. */
export function sameModel(a: string, b: string) {
  const [first, second] = [plainName(a), plainName(b)];
  // Why: A name without a version may be any version of that family, and one agent may leave out the maker's name.
  const covers = (short: string, long: string) => {
    const parts = long.split("-");
    if (long.endsWith(`-${short}`)) return true;
    return !/\d/.test(short) && short.split("-").every((part) => parts.includes(part));
  };
  return first === second || covers(first, second) || covers(second, first);
}
