import type { CloseoutRoute } from "../closeout-spec";
import type { RepositoryRoute } from "../repository-config";

export type RouteSnapshot = {
  sources?: { implementer?: string };
  route?: Partial<RepositoryRoute> | { none: string };
  routeDisabled?: string;
  repositoryConfig?: { merge?: { highRiskPaths?: readonly string[] } };
};

export function closeoutRouteFor(
  snapshot: RouteSnapshot | null | undefined,
): CloseoutRoute | undefined {
  const route = snapshot?.route;
  if (!route || "none" in route || !route.name || route.review !== "security") return undefined;
  if (snapshot.sources?.implementer !== "route" || snapshot.routeDisabled) return undefined;
  if (!route.paths || route.maxFiles === undefined || route.maxLines === undefined)
    return undefined;
  return {
    name: route.name,
    review: "security",
    paths: [...route.paths],
    maxFiles: route.maxFiles,
    maxLines: route.maxLines,
    highRiskGlobs: [...(snapshot.repositoryConfig?.merge?.highRiskPaths ?? [])],
  };
}

export function commandRoute(
  route: CloseoutRoute | undefined,
): { closeoutRoute: Omit<CloseoutRoute, "review"> } | Record<never, never> {
  if (!route) return {};
  const { review: _review, ...fields } = route;
  return { closeoutRoute: fields };
}
