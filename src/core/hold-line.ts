import { type HOLD_REASONS, WAIT_REASONS } from "./waits";

export function holdLine(hold: {
  reason: (typeof HOLD_REASONS)[number];
  blockers: string[];
  files?: string[];
  start?: true;
}): string {
  if (hold.reason === "overlap" && hold.blockers.length)
    return overlapLine(hold.blockers[0]!, hold.files ?? [], hold.start);
  if ((hold.reason === "slot" || hold.reason === "paused") && hold.blockers[0])
    return hold.blockers[0];
  return hold.reason === "blocked" && hold.blockers.length
    ? `blocked by ${hold.blockers.join(", ")}`
    : WAIT_REASONS[hold.reason].line;
}

export function overlapLine(blocker: string, files: readonly string[], start?: true): string {
  return `waiting for ${blocker} to ${start ? "start" : "merge"}${bothChange(files)}`;
}

export function bothChange(files: readonly string[]): string {
  const names = [...new Set(files.map((path) => path.slice(path.lastIndexOf("/") + 1)))];
  return names.length ? ` (both change ${names.join(", ")})` : "";
}
