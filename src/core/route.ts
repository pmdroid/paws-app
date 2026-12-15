import { BUILT_IN_HIGH_RISK_GLOBS, classifyRisk } from "./risk";

type RouteFit = { fits: true } | { fits: false; reason: string };

export function routeFits(
  route: { paths: readonly string[]; maxFiles: number; maxLines: number },
  change: { paths: readonly string[]; lines: number },
  highRiskGlobs: readonly string[],
): RouteFit {
  const paths = [...new Set(change.paths)];
  if (paths.length === 0) return { fits: false, reason: "The change has no files." };
  const glob = paths.find((path) => /[*?[{]/.test(path));
  if (glob !== undefined) return { fits: false, reason: `${glob} names a glob, not a file.` };
  const matchers = route.paths.map((pattern) => new Bun.Glob(pattern));
  const outside = paths.find((path) => !matchers.some((matcher) => matcher.match(path)));
  if (outside !== undefined)
    return { fits: false, reason: `${outside} is outside the route's paths.` };
  const risk = classifyRisk(paths, [...BUILT_IN_HIGH_RISK_GLOBS, ...highRiskGlobs]);
  if (risk.tier === "high") return { fits: false, reason: `${risk.paths[0]} is a high-risk path.` };
  if (paths.length > route.maxFiles)
    return { fits: false, reason: `${paths.length} files, over max_files ${route.maxFiles}.` };
  if (change.lines > route.maxLines)
    return { fits: false, reason: `${change.lines} lines, over max_lines ${route.maxLines}.` };
  return { fits: true };
}
