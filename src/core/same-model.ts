const plainName = (model: string) =>
  model
    .trim()
    .toLowerCase()
    .replace(/^.*\//, "")
    .replace(/^claude-/, "")
    .replace(/\[1m\]$/, "")
    .replace(/:[a-z][a-z0-9-]*$/, "")
    .replaceAll(/[.:]/g, "-")
    .replace(/-(?:fast|free)$/, "")
    .replace(/[-@](?:latest|\d{4}|\d{8}|\d{4}-\d{2}-\d{2})$/, "");

/* Invariant: When it can't tell, it says "same", so a review never counts as independent by mistake. */
export function sameModel(a: string, b: string) {
  const [first, second] = [plainName(a), plainName(b)];
  // Why: "opus" and "gemini-flash-latest" name no version, so they may be claude-opus-4.6 and gemini-2.5-flash.
  const covers = (short: string, long: string) => {
    const parts = long.split("-");
    return !/\d/.test(short) && short.split("-").every((part) => parts.includes(part));
  };
  return first === second || covers(first, second) || covers(second, first);
}
