import {
  experimentalSettings,
  parseExperimentalSettings,
  planningSettings,
  readSettingSections,
  readSlackAgentGate,
  writeExperimentalSettings,
  type ExperimentalSettings,
} from "../config";
import { journalCaught } from "../journal";
import { isWorkspaceAdmin } from "../workspace";
import { json, localRequest, readJson, sameToken } from "./handler";

export const EXPERIMENTAL_SETTINGS_PATH = "/api/settings/experimental";

export type ExperimentalSettingsOptions = {
  home: string;
  csrfToken: string;
  trustedOrigin?: string;
  role?: string;
  audit: (action: string, subject: string) => Promise<void>;
};

const NAMES: Record<keyof ExperimentalSettings, string> = {
  prLabelTool: "the pull request label tool",
  linkedPullRequests: "linked pull requests",
  moveStoredSessions: "moving stored sessions to a free runner",
  mcpServers: "MCP servers",
  slackAgent: "the Slack agent and connections",
  pullRequestArtifacts: "pull request artifacts",
  itemSpendBudget: "the item spend budget",
  agentTurnLimit: "the agent turn limit",
  pluginSystem: "the plugin system",
};

/**
 * The shared guard for every Slack agent and Connections route: while the switch is off the
 * route answers 404 as if it did not exist. It reads the stored switch, not the cached one.
 */
export async function slackAgentRouteClosed(home: string): Promise<Response | null> {
  return (await readSlackAgentGate(home)).enabled ? null : json({ error: "Not found" }, 404);
}

export async function handleExperimentalSettingsRequest(
  request: Request,
  options: ExperimentalSettingsOptions,
): Promise<Response | null> {
  if (new URL(request.url).pathname !== EXPERIMENTAL_SETTINGS_PATH) return null;
  if (!localRequest(request, options.trustedOrigin))
    return json(
      { error: "Experimental settings are only available on the local Paws origin" },
      403,
    );
  const listing = () =>
    json({
      ...experimentalSettings(options.home),
      planningSessions: planningSettings(readSettingSections(options.home)["planning"]).enabled,
    });
  if (request.method === "GET") return listing();
  if (request.method !== "PUT") return json({ error: "Method not allowed" }, 405);
  if (options.role !== undefined && !isWorkspaceAdmin(options.role))
    return json({ error: "Only workspace admins can change experimental features." }, 403);
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return json({ error: "CSRF token missing" }, 403);
  let change: Partial<ExperimentalSettings>;
  try {
    change = parseExperimentalSettings(await readJson(request));
  } catch (error) {
    journalCaught(error, "experimental.handleExperimentalSettingsRequest.parse", null);
    return json({ error: error instanceof Error ? error.message : "Invalid settings" }, 400);
  }
  const { before, after } = await writeExperimentalSettings(options.home, change);
  for (const key of Object.keys(NAMES) as (keyof ExperimentalSettings)[])
    if (before[key] !== after[key])
      await options.audit(
        "settings.experimental",
        `Set ${NAMES[key]} (experimental) from ${before[key] ? "on" : "off"} to ${after[key] ? "on" : "off"}`,
      );
  return listing();
}
