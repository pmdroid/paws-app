/* Invariant: Starts the command of a plugin's check, which is recorded like a review. */
export const VERIFY_STAGE_PREFIX = "Verify stage · ";

function findingPlace(location: string): { path: string; lines: string } {
  const trimmed = location.trim();
  const match = /^(.+?):(\d+)(?:-(\d+)|:\d+)?$/.exec(trimmed);
  if (!match) return { path: cleanPath(trimmed), lines: "" };
  const first = Number(match[2]);
  const last = match[3] === undefined ? first : Number(match[3]);
  return { path: cleanPath(match[1]!), lines: last > first ? `${first}-${last}` : String(first) };
}

function normalizeFindingText(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.!;:,\s]+$/, "");
}

export function reviewFindingKey(input: {
  repository: string;
  location: string;
  text: string;
}): string {
  const place = findingPlace(input.location);
  return JSON.stringify([
    input.repository.trim().toLowerCase(),
    place.path,
    place.lines,
    normalizeFindingText(input.text),
  ]);
}

function cleanPath(path: string): string {
  const bare = path.trim().replace(/^`|`$/g, "").trim();
  return bare.startsWith("./") ? bare.slice(2) : bare;
}
