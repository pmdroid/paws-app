import { send } from "../http-contract";
import { repositoryContracts as contracts } from "./http-contracts";
export { repositoryContracts, HTTP_CONTRACTS } from "./http-contracts";
import {
  hasRulecheckRules,
  policyChecks,
  PolicyReadUnavailable,
  type PolicyCheck,
} from "../closeout-spec";
import type { CheckView, RepositoryChecksView } from "../dashboard";
import { memberRepositoriesSteps, type Db } from "../db";
import { journalCaught } from "../journal";
import { closeoutRouteFor } from "../loop";
import type { RepositoryConfig, RepositoryRoute } from "../repository-config";
import type { WorkspacePrincipal } from "../workspace";

type CheckPlugin = Omit<NonNullable<CheckView["plugin"]>, "id">;

const QUERY_LENGTH = 8_192;
const PATHS = 200;
const PATH_LENGTH = 256;

const failed = (status: number, error: string) => send(contracts.checks, status, { error });

/* Security: These paths come from the address, so they are bounded, only compared with the policy's patterns
   and never opened. */
function changedPaths(values: readonly string[]): string[] | null {
  const paths = [...new Set(values)].filter(Boolean);
  const valid = (path: string) =>
    path.length <= PATH_LENGTH &&
    !/[\p{Cc}\\]/u.test(path) &&
    path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
  return paths.length <= PATHS && paths.every(valid) ? paths : null;
}

export function createRepositoryChecksHandler(options: {
  store: Db;
  mirror(repository: string): string;
  readConfig(repository: string): Promise<RepositoryConfig>;
  rulecheckProblem?(): string | undefined;
  plugin(check: { id: string; stage: NonNullable<PolicyCheck["stage"]> }): Promise<CheckPlugin>;
}) {
  async function view(
    repository: string,
    paths: readonly string[],
    routeName: string | null,
  ): Promise<RepositoryChecksView | Response> {
    const config = await options.readConfig(repository);
    if (config.mainCommit === undefined) throw new PolicyReadUnavailable(config.error ?? "no main");
    const routes: readonly RepositoryRoute[] = config.agents?.routing ?? [];
    const checksRoute = routes.find((route) => route.name === routeName);
    if (routeName !== null && !checksRoute)
      return failed(400, `main has no routing rule named ${routeName.slice(0, 40)}.`);
    const route = closeoutRouteFor({ checksRoute, repositoryConfig: config });
    const mirror = options.mirror(repository);
    const rulecheck = await hasRulecheckRules(mirror, config.mainCommit);
    const policy = await policyChecks(
      mirror,
      config.mainCommit,
      paths.length > 0 ? { paths, ...(route ? { route } : {}) } : undefined,
    );
    const mode = config.rulecheck?.mode ?? "shadow";
    const problem = rulecheck ? options.rulecheckProblem?.() : undefined;
    const error =
      policy.error ??
      (config.missing ? undefined : config.error) ??
      (mode === "enforce" ? problem : undefined);
    return {
      repository,
      mainCommit: config.mainCommit,
      policyDigest: policy.digest,
      ...(error === undefined ? {} : { error }),
      checks: await Promise.all(
        policy.checks.map(async ({ stage, ...check }) =>
          stage === undefined
            ? check
            : {
                ...check,
                plugin: { id: stage.id, ...(await options.plugin({ id: check.id, stage })) },
              },
        ),
      ),
      ...(rulecheck ? { rulecheck: mode } : {}),
      routes: routes.map(({ name, checks }) => ({ name, profile: checks ?? null })),
      ...(policy.preview ? { preview: policy.preview } : {}),
    };
  }

  return async (request: Request, principal?: WorkspacePrincipal): Promise<Response> => {
    const url = new URL(request.url);
    const route = url.pathname === contracts.list.path ? contracts.list : contracts.checks;
    if (principal === undefined) return send(route, 401, { error: "Sign in to Paws." });
    if (request.method !== "GET") return send(route, 405, { error: "Method not allowed." });
    const mine = await options.store.run((q) =>
      memberRepositoriesSteps(q, principal.workspaceId, principal.userId),
    );
    if (route === contracts.list) return send(route, 200, { repositories: mine });
    const named = /^\/api\/repositories\/([\w.-]+)\/([\w.-]+)\/checks$/.exec(url.pathname);
    const name = named && `${named[1]}/${named[2]}`.toLowerCase();
    const repository = mine.find((entry) => entry.toLowerCase() === name);
    // Security: Someone without access gets the answer of a repository that isn't there.
    if (repository === undefined) return failed(404, "Paws has no such repository for you.");
    if (url.search.length > QUERY_LENGTH) return failed(400, "Name fewer changed files.");
    const paths = changedPaths(url.searchParams.getAll("paths"));
    if (paths === null)
      return failed(
        400,
        `Name up to ${PATHS} changed files, each as a path from the repository's root.`,
      );
    try {
      const answer = await view(repository, paths, url.searchParams.get("route") || null);
      return answer instanceof Response ? answer : send(route, 200, answer);
    } catch (error) {
      if (!(error instanceof PolicyReadUnavailable)) throw error;
      journalCaught(error, "repository-checks.read", null);
      return failed(503, `Paws can't read main of ${repository} right now. Try again.`);
    }
  };
}
