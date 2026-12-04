import { mirrorPath } from "../acp";
import { diskMirrorMain } from "../closeout-spec";
import {
  listWorkspaceRepositoryNamesSteps,
  repositoryRuleModesSteps,
  setRepositoryRuleModeSteps,
  type Db,
  type RepositoryRuleMode,
} from "../db";
import { journalCaught } from "../journal";
import {
  readMirrorRepositoryConfig,
  resolveRepositorySettings,
  type RepositoryConfig,
} from "../repository-config";
import { isWorkspaceAdmin } from "../workspace";
import { isRecord, json, localRequest, readJson, sameToken } from "./handler";

export const REPOSITORY_RULES_SETTINGS_PATH = "/api/settings/repository-rules";

const MODES: readonly RepositoryRuleMode[] = ["shadow", "enforce"];

export type RepositoryRulesSettingsOptions = {
  store: Db;
  csrfToken: string;
  workspaceId: string;
  pawsHome: string;
  readConfig?: (repository: string) => Promise<RepositoryConfig>;
  trustedOrigin?: string;
  role?: string;
  userId?: string;
  audit: (action: string, subject: string) => Promise<void>;
  now?: () => number;
};

export async function handleRepositoryRulesSettingsRequest(
  request: Request,
  options: RepositoryRulesSettingsOptions,
): Promise<Response | null> {
  if (new URL(request.url).pathname !== REPOSITORY_RULES_SETTINGS_PATH) return null;
  if (!localRequest(request, options.trustedOrigin))
    return json({ error: "Rule settings are only available on the local Paws origin" }, 403);
  if (options.role !== undefined && !isWorkspaceAdmin(options.role))
    return json({ error: "Only workspace admins can read or change rule settings." }, 403);
  try {
    if (request.method === "GET") return json(await listing(options));
    if (request.method !== "PUT") return json({ error: "Method not allowed" }, 405);
    return await change(request, options);
  } catch (error) {
    journalCaught(error, "repository-rules.handleRequest", null);
    return json({ error: "Rule settings could not be read or saved" }, 503);
  }
}

async function listing(options: RepositoryRulesSettingsOptions) {
  const { names, modes } = await options.store.run(function* (q) {
    return {
      names: yield* listWorkspaceRepositoryNamesSteps(q, options.workspaceId),
      modes: yield* repositoryRuleModesSteps(q, options.workspaceId),
    };
  });
  const repositories = await Promise.all(
    [...names]
      .sort((a, b) => a.localeCompare(b))
      .map(async (repository) => {
        const [file, rules] = await Promise.all([
          readConfig(options, repository),
          hasRules(options.pawsHome, repository),
        ]);
        const { ruleMode } = resolveRepositorySettings(file, {
          ruleMode: modes.get(repository.toLowerCase()),
        });
        return { repository, mode: ruleMode.value, source: ruleMode.source, hasRules: rules };
      }),
  );
  return { repositories };
}

function readConfig(options: RepositoryRulesSettingsOptions, repository: string) {
  if (options.readConfig) return options.readConfig(repository);
  const [owner = "", repo = ""] = repository.split("/");
  return readMirrorRepositoryConfig(mirrorPath(options.pawsHome, owner, repo));
}

async function hasRules(pawsHome: string, repository: string): Promise<boolean> {
  try {
    const [owner = "", repo = ""] = repository.split("/");
    const mirror = mirrorPath(pawsHome, owner, repo);
    const main = await diskMirrorMain(mirror);
    if (!main.ok) return false;
    const exists = Bun.spawn(
      ["git", "--git-dir", mirror, "cat-file", "-e", `${main.commit}:.rulecheck/rules`],
      { stdin: "ignore", stdout: "ignore", stderr: "ignore" },
    );
    return (await exists.exited) === 0;
  } catch (error) {
    journalCaught(error, "repository-rules.hasRules", null);
    return false;
  }
}

async function change(
  request: Request,
  options: RepositoryRulesSettingsOptions,
): Promise<Response> {
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return json({ error: "CSRF token missing" }, 403);
  let body: unknown;
  try {
    body = await readJson(request);
  } catch (error) {
    journalCaught(error, "repository-rules.readJson", null);
    return json({ error: "Expected a JSON body of at most 128 KiB" }, 400);
  }
  if (!isRecord(body) || typeof body.repository !== "string")
    return json({ error: "Send the repository as owner/repo." }, 400);
  const mode = MODES.find((known) => known === body.mode);
  if (mode === undefined) return json({ error: "Send mode as shadow or enforce." }, 400);
  const wanted = body.repository.toLowerCase();
  const names = await options.store.run((q) =>
    listWorkspaceRepositoryNamesSteps(q, options.workspaceId),
  );
  const repository = names.find((name) => name.toLowerCase() === wanted);
  if (repository === undefined)
    return json({ error: `${body.repository} is not in this workspace's repositories.` }, 404);
  const file = await readConfig(options, repository);
  if (resolveRepositorySettings(file, {}).ruleMode.source === "paws.yaml")
    return json({ error: "This setting comes from .agents/paws.yaml on main" }, 409);
  await options.store.transaction((q) =>
    setRepositoryRuleModeSteps(q, {
      workspaceId: options.workspaceId,
      repository,
      mode,
      now: (options.now ?? Date.now)(),
      updatedBy: options.userId ?? null,
    }),
  );
  await options.audit("settings.repository-rules", `Set the rule mode of ${repository} to ${mode}`);
  return json(await listing(options));
}
