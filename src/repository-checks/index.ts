import { send } from "../http-contract";
import { repositoryContracts as contracts } from "./http-contracts";
export { repositoryContracts, HTTP_CONTRACTS } from "./http-contracts";
import {
  hasRulecheckRules,
  policyChecks,
  PolicyReadUnavailable,
  type PolicyCheck,
  type PolicyChecks,
} from "../closeout-spec";
import type { CheckView, RepositoryChecksView } from "../dashboard";
import { effectivePolicy } from "./effective";
import {
  listLocalRepositoriesSteps,
  storedWorkspaceModeSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  memberRepositoriesSteps,
  type Db,
} from "../db";
import { journalCaught } from "../journal";
import { closeoutRouteFor } from "../loop";
import {
  REPOSITORY_CONFIG_PATH,
  type RepositoryConfig,
  type RepositoryRoute,
} from "../repository-config";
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

function problemOf(
  config: RepositoryConfig,
  policy: PolicyChecks,
  detailed: boolean,
): Pick<RepositoryChecksView, "error" | "problem"> | undefined {
  const file = REPOSITORY_CONFIG_PATH;
  if (config.missing && detailed)
    return {
      error: ".agents/paws.yaml is missing. Add it on the trusted branch before starting work.",
      problem: { file, kind: "missing" },
    };
  if (!config.missing && config.error !== undefined) {
    const setting = config.setting === undefined ? {} : { setting: config.setting };
    return { error: config.error, problem: { file, kind: "invalid", ...setting } };
  }
  if (policy.error !== undefined) return { error: policy.error, problem: policy.problem };
  if (config.installProblem !== undefined)
    return { error: config.installProblem, problem: { file, kind: "install" } };
  return undefined;
}

export function createRepositoryChecksHandler(options: {
  store: Db;
  mirror(repository: string): string;
  readConfig(repository: string): Promise<RepositoryConfig>;
  plugin(
    check: { id: string; stage: NonNullable<PolicyCheck["stage"]> },
    workspaceId: string,
  ): Promise<CheckPlugin>;
}) {
  async function view(
    repository: string,
    paths: readonly string[],
    routeName: string | null,
    detailed: boolean,
    workspaceId: string,
    folder?: { name: string; branch: string },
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
    const found = problemOf(config, policy, detailed);
    return {
      repository,
      mainCommit: config.mainCommit,
      policyDigest: policy.digest,
      ...(folder ? { folder: { name: folder.name, branch: folder.branch } } : {}),
      ...(detailed && found === undefined
        ? { policy: effectivePolicy(config, policy, !!folder) }
        : {}),
      ...found,
      checks: await Promise.all(
        policy.checks.map(async ({ stage, ...check }) =>
          stage === undefined
            ? check
            : {
                ...check,
                plugin: {
                  id: stage.id,
                  ...(await options.plugin({ id: check.id, stage }, workspaceId)),
                },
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
    const { workspaceId, userId } = principal;
    const { repositories: mine, folders } = await options.store.run(function* (q) {
      if ((yield* storedWorkspaceModeSteps(q)) !== "local")
        return {
          repositories: yield* memberRepositoriesSteps(q, workspaceId, userId),
          folders: undefined,
        };
      const member = yield* workspaceMemberSteps(q, workspaceId, userId);
      const local =
        principal.role === "admin" && workspaceMemberUsable(member) && member.role === "admin"
          ? yield* listLocalRepositoriesSteps(q, workspaceId)
          : [];
      return {
        repositories: [],
        folders: local.map(({ id, name, branch }) => ({
          id: id.replace("local:", "_local/"),
          name,
          branch,
        })),
      };
    });
    if (route === contracts.list)
      return send(route, 200, { repositories: mine, ...(folders ? { folders } : {}) });
    const named = /^\/api\/repositories\/([\w.-]+)\/([\w.-]+)\/checks$/.exec(url.pathname);
    const name = named && `${named[1]}/${named[2]}`.toLowerCase();
    const folder = folders?.find((entry) => entry.id.toLowerCase() === name);
    const repository =
      folder?.id.replace("_local/", "local:") ?? mine.find((entry) => entry.toLowerCase() === name);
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
      const answer = await view(
        repository,
        paths,
        url.searchParams.get("route") || null,
        url.searchParams.get("policy") === "1",
        workspaceId,
        folder,
      );
      return answer instanceof Response ? answer : send(route, 200, answer);
    } catch (error) {
      if (!(error instanceof PolicyReadUnavailable)) throw error;
      journalCaught(error, "repository-checks.read", null);
      return failed(503, `Paws can't read main of ${repository} right now. Try again.`);
    }
  };
}
