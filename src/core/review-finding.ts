/* Invariant: Starts the command of a plugin's check, which is recorded like a review. */
export const VERIFY_STAGE_PREFIX = "Verify stage · ";

export type ReviewFindingStatus = "open" | "filed" | "dismissed" | "gone";

export type FindingPlace = { path: string; lines: string; firstLine: number | null };

export function findingPlace(location: string): FindingPlace {
  const trimmed = location.trim();
  const match = /^(.+?):(\d+)(?:-(\d+)|:\d+)?$/.exec(trimmed);
  const path = cleanPath(match ? match[1]! : trimmed);
  if (!match) return { path, lines: "", firstLine: null };
  const first = Number(match[2]);
  const last = match[3] === undefined ? first : Number(match[3]);
  return {
    path,
    lines: last > first ? `${first}-${last}` : String(first),
    firstLine: first,
  };
}

export function normalizeFindingText(text: string): string {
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
