import {
  runnerPackagesSteps,
  runnerRecentRepositoriesSteps,
  setRunnerPackageListSteps,
  type Db,
} from "../db";
import { journalCaught } from "../journal";
import type { RepositoryVm } from "../repository-config";
import { RunnerPackageRequestsSchema } from "../runner-protocol";
import { isWorkspaceAdmin } from "../workspace";
import { isRecord, json, localRequest, readJson, sameToken } from "./handler";

export const RUNNER_PACKAGES_SETTINGS_PATH = "/api/settings/runner-packages";

const REQUEST_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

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
  const since = (options.now ?? Date.now)() - REQUEST_WINDOW_MS;
  const found = await options.store.run(function* (q) {
    const saved = yield* runnerPackagesSteps(q, options.workspaceId, runnerId);
    return (
      saved && { ...saved, repositories: yield* runnerRecentRepositoriesSteps(q, runnerId, since) }
    );
  });
  if (!found) return null;
  const { repositories, ...saved } = found;
  const requests = await Promise.all(
    repositories.map((repository) =>
      options.readVm(repository).catch((error: unknown) => {
        journalCaught(error, "runner-packages.readVm", null);
        return { packages: [] };
      }),
    ),
  );
  const asking = new Map<string, string[]>();
  requests.forEach((vm, index) => {
    for (const name of new Set(vm.packages))
      asking.set(name, [...(asking.get(name) ?? []), repositories[index]!]);
  });
  const listed = new Set(saved.packages);
  const requested = [...asking]
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([name, from]) => ({ name, repositories: from, listed: listed.has(name) }));
  return { runnerId, ...saved, requested };
}
