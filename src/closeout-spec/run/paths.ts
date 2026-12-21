import { anyPathMatches } from "../policy/paths";

export function matchPaths(
  patterns: readonly string[],
  paths: readonly string[],
  except: readonly string[] = [],
): boolean {
  return anyPathMatches(patterns, paths, except);
}
