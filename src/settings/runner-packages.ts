import {
  RUNNER_PACKAGE_REQUEST_WINDOW_MS,
  runnerPackageRequestSteps,
  runnerPackagesSteps,
  runnerRecentRepositoriesSteps,
  setRunnerPackageListSteps,
  type Db,
} from "../db";
import { journalCaught } from "../journal";
import type { RepositoryVm } from "../repository-config";
import { MAX_RUNNER_PACKAGES, RunnerPackageRequestsSchema } from "../runner-protocol";
import { isWorkspaceAdmin } from "../workspace";
import { isRecord, json, localRequest, readJson, sameToken } from "./handler";

export const RUNNER_PACKAGES_SETTINGS_PATH = "/api/settings/runner-packages";

export type RunnerPackagesSettingsOptions = {
  store: Db;
  csrfToken: string;
  workspaceId: string;
  readVm: (repository: string) => Promise<RepositoryVm & { error?: string }>;
  trustedOrigin?: string;
  role?: string;
  userId?: string;
  audit: (action: string, subject: string) => Promise<void>;
  now?: () => number;
};

export async function handleRunnerPackagesSettingsRequest(
  request: Request,
  options: RunnerPackagesSettingsOptions,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== RUNNER_PACKAGES_SETTINGS_PATH) return null;
  if (!localRequest(request, options.trustedOrigin))
    return json({ error: "Runner packages are only available on the local Paws origin" }, 403);
  if (options.role !== undefined && !isWorkspaceAdmin(options.role))
    return json({ error: "Only workspace admins can see or change runner packages." }, 403);
  if (request.method !== "GET" && request.method !== "PUT")
    return json({ error: "Method not allowed" }, 405);
  const runnerId = url.searchParams.get("runner");
  if (!runnerId) return json({ error: "Name the runner as ?runner=<id>." }, 400);
  try {
    if (request.method === "PUT") {
      const refused = await change(request, options, runnerId);
      if (refused) return refused;
    }
    const listing = await read(options, runnerId);
    return listing ? json(listing) : json({ error: "No such runner in this workspace." }, 404);
  } catch (error) {
    journalCaught(error, "runner-packages.handleRequest", null);
    return json({ error: "Runner packages could not be read or saved" }, 503);
  }
}

async function change(
  request: Request,
  options: RunnerPackagesSettingsOptions,
  runnerId: string,
): Promise<Response | null> {
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return json({ error: "CSRF token missing" }, 403);
  let body: unknown;
  try {
    body = await readJson(request);
  } catch (error) {
    journalCaught(error, "runner-packages.readJson", null);
    return json({ error: "Expected a JSON body of at most 128 KiB" }, 400);
  }
  const parsed = RunnerPackageRequestsSchema.safeParse(isRecord(body) ? body.packages : undefined);
  if (!isRecord(body) || Object.keys(body).some((key) => key !== "packages") || !parsed.success)
    return json(
      {
        error:
          "Send {packages: string[]}: at most 200 names of lowercase letters, digits, +, . and -.",
      },
      400,
    );
  const packages = [...new Set(parsed.data)];
  const saved = await options.store.transaction((q) =>
    setRunnerPackageListSteps(q, {
      workspaceId: options.workspaceId,
      runnerId,
      packages,
      userId: options.userId ?? null,
      now: (options.now ?? Date.now)(),
    }),
  );
  if (!saved) return json({ error: "No such runner in this workspace." }, 404);
  await options.audit(
    "settings.runner-packages",
    `Set the packages of runner ${runnerId}: ${packages.join(", ") || "none"}`,
  );
  return null;
}

async function read(options: RunnerPackagesSettingsOptions, runnerId: string) {
  const at = (options.now ?? Date.now)();
  const found = await options.store.run(function* (q) {
    const saved = yield* runnerPackagesSteps(q, options.workspaceId, runnerId);
    if (!saved) return null;
    const request = yield* runnerPackageRequestSteps(q, runnerId, at);
    const repositories =
      request?.repositories ??
      (yield* runnerRecentRepositoriesSteps(q, runnerId, at - RUNNER_PACKAGE_REQUEST_WINDOW_MS));
    return { saved, repositories, eligible: request !== undefined };
  });
  if (!found) return null;
  const { saved, repositories, eligible } = found;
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
  const listed = new Set(saved.packages);
  const selected = new Set(
    [...new Set([...listed, ...asking.keys()])].slice(0, MAX_RUNNER_PACKAGES),
  );
  const requested = [...asking]
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([name, from]) => ({
      name,
      repositories: from,
      listed: listed.has(name),
      automatic: eligible && selected.has(name),
    }));
  return { runnerId, ...saved, requested, errors };
}
