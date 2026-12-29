import type { CloseoutRoute } from "../closeout-spec";
import type { RepositoryRoute } from "../repository-config";

export type RouteSnapshot = {
  // Why: The profile belongs to the kind of work, so it stays when another agent does the work.
  checksRoute?: Partial<RepositoryRoute>;
  repositoryConfig?: { merge?: { highRiskPaths?: readonly string[] } };
};

export function closeoutRouteFor(
  snapshot: RouteSnapshot | null | undefined,
): CloseoutRoute | undefined {
  const route = snapshot?.checksRoute;
  if (!route?.name || !route.checks || !route.paths) return undefined;
  if (route.maxFiles === undefined || route.maxLines === undefined) return undefined;
  return {
    name: route.name,
    profile: route.checks,
    paths: [...route.paths],
    maxFiles: route.maxFiles,
    maxLines: route.maxLines,
    highRiskGlobs: [...(snapshot?.repositoryConfig?.merge?.highRiskPaths ?? [])],
  };
}

export function commandRoute(
  route: CloseoutRoute | undefined,
): { closeoutRoute: CloseoutRoute } | Record<never, never> {
  return route ? { closeoutRoute: route } : {};
}

/* Why: An optional review runs only when a profile adds it, and then on every change. */
export function reviewsEveryChange(
  check: { paths?: string[]; minChangedLines?: number; profiles?: string[] },
  route: CloseoutRoute | undefined,
): boolean {
  if (check.profiles) return route !== undefined && check.profiles.includes(route.profile);
  return !check.paths?.length && !((check.minChangedLines ?? 0) > 0);
}
