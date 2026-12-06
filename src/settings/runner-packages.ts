import { runnerPackagesSteps, runnerRecentRepositoriesSteps, type Db } from "../db";
import { journalCaught } from "../journal";
import type { RepositoryVm } from "../repository-config";
import { isWorkspaceAdmin } from "../workspace";
import { json, localRequest } from "./handler";

export const RUNNER_PACKAGES_SETTINGS_PATH = "/api/settings/runner-packages";

export type RunnerPackagesSettingsOptions = {
  store: Db;
  workspaceId: string;
  readVm: (repository: string) => Promise<RepositoryVm & { error?: string }>;
  trustedOrigin?: string;
  role?: string;
  now?: () => number;
};

export async function handleRunnerPackagesSettingsRequest(
  request: Request,
  options: RunnerPackagesSettingsOptions,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== RUNNER_PACKAGES_SETTINGS_PATH) return null;
  if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
  if (!localRequest(request, options.trustedOrigin))
    return json({ error: "Runner packages are only available on the local Paws origin" }, 403);
  if (options.role !== undefined && !isWorkspaceAdmin(options.role))
    return json({ error: "Only workspace admins can see runner packages." }, 403);
  const runnerId = url.searchParams.get("runner");
  if (!runnerId) return json({ error: "Name the runner as ?runner=<id>." }, 400);
  try {
    const listing = await read(options, runnerId);
    return listing ? json(listing) : json({ error: "No such runner in this workspace." }, 404);
  } catch (error) {
    journalCaught(error, "runner-packages.handleRequest", null);
    return json({ error: "Runner packages could not be read" }, 503);
  }
}

async function read(options: RunnerPackagesSettingsOptions, runnerId: string) {
  const at = (options.now ?? Date.now)();
  const found = await options.store.run(function* (q) {
    const states = yield* runnerPackagesSteps(q, options.workspaceId, runnerId);
    if (!states) return null;
    const repositories = yield* runnerRecentRepositoriesSteps(q, runnerId, at);
    return { states, repositories };
  });
  if (!found) return null;
  const { states, repositories } = found;
  const requests = await Promise.all(
    repositories.map(async (repository) => {
      try {
        return await options.readVm(repository);
      } catch (error) {
        journalCaught(error, "runner-packages.readVm", null);
        return { packages: [], error: "Repository package configuration could not be read." };
      }
    }),
  );
  const asking = new Map<string, string[]>();
  const errors = requests.flatMap((vm, index) => {
    const repository = repositories[index]!;
    if (vm.error) return [{ repository, error: vm.error }];
    for (const name of new Set(vm.packages))
      asking.set(name, [...(asking.get(name) ?? []), repository]);
    return [];
  });
  const requested = [...asking]
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([name, sources]) => ({ name, repositories: sources }));
  return { runnerId, states, requested, errors };
}
