import { routeFits } from "../../core";
import { anyPathMatches } from "../policy/paths";
import type { Gate } from "../types";

export type CloseoutRoute = {
  name: string;
  review: "security" | "none";
  paths: string[];
  maxFiles: number;
  maxLines: number;
  highRiskGlobs: string[];
};

export const INDEPENDENT_REVIEW_ID = "independent-review";

type RouteItem = {
  id: string;
  kind: string;
  gate: Gate;
  paths?: readonly string[];
  except?: readonly string[];
  minChangedLines?: number;
};

export function routeSkips(
  route: CloseoutRoute | undefined,
  items: readonly RouteItem[],
  gate: Gate,
  change: {
    paths: readonly string[] | null | undefined;
    lines: number | undefined;
    baseHighRiskGlobs: readonly string[] | undefined;
  },
): Map<string, string> {
  const skips = new Map<string, string>();
  const { paths, lines, baseHighRiskGlobs } = change;
  if (!route || paths == null || lines === undefined || baseHighRiskGlobs === undefined)
    return skips;
  const fit = routeFits(route, { paths, lines }, [...route.highRiskGlobs, ...baseHighRiskGlobs]);
  if (!fit.fits) return skips;
  const reviews = items.filter((item) => item.kind === "review" && item.gate === gate);
  if (route.review === "none") {
    for (const item of reviews)
      skips.set(item.id, `skipped by route \`${route.name}\` (review: none)`);
    return skips;
  }
  const runs = (item: RouteItem) =>
    (!item.paths?.length || anyPathMatches(item.paths, paths, item.except)) &&
    (item.minChangedLines === undefined || lines >= item.minChangedLines);
  if (
    reviews.some((item) => item.id === INDEPENDENT_REVIEW_ID) &&
    reviews.some((item) => item.id !== INDEPENDENT_REVIEW_ID && runs(item))
  )
    skips.set(INDEPENDENT_REVIEW_ID, `skipped by route ${route.name}`);
  return skips;
}
