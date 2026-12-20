import { saveSettingsSections } from "./file";
import { readSettingSections, type SettingSections } from "./settings-store";

export type ExperimentalSettings = {
  prLabelTool: boolean;
  linkedPullRequests: boolean;
  moveStoredSessions: boolean;
  pullRequestArtifacts: boolean;
  itemSpendBudget: boolean;
  agentTurnLimit: boolean;
  pluginSystem: boolean;
};

const KEYS = {
  prLabelTool: "pr_label_tool",
  linkedPullRequests: "linked_pull_requests",
  moveStoredSessions: "move_stored_sessions",
  pullRequestArtifacts: "pull_request_artifacts",
  itemSpendBudget: "item_spend_budget",
  agentTurnLimit: "agent_turn_limit",
  pluginSystem: "plugin_system",
} as const;

export function experimentalSettings(home: string): ExperimentalSettings {
  return storedExperimental(readSettingSections(home));
}

function experimentalTable(sections: SettingSections): Record<string, unknown> {
  const section = sections["experimental"];
  return typeof section === "object" && section !== null && !Array.isArray(section)
    ? (section as Record<string, unknown>)
    : {};
}

export function storedExperimental(sections: SettingSections): ExperimentalSettings {
  const table = experimentalTable(sections);
  return {
    prLabelTool: table[KEYS.prLabelTool] === true,
    linkedPullRequests: table[KEYS.linkedPullRequests] === true,
    moveStoredSessions: table[KEYS.moveStoredSessions] === true,
    pullRequestArtifacts: table[KEYS.pullRequestArtifacts] === true,
    itemSpendBudget: table[KEYS.itemSpendBudget] === true,
    agentTurnLimit: table[KEYS.agentTurnLimit] === true,
    pluginSystem: table[KEYS.pluginSystem] === true,
  };
}

export function parseExperimentalSettings(value: unknown): Partial<ExperimentalSettings> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("experimental must be an object");
  const entries = Object.entries(value as Record<string, unknown>);
  if (
    entries.length === 0 ||
    entries.some(([key, enabled]) => !Object.hasOwn(KEYS, key) || typeof enabled !== "boolean")
  )
    throw new Error(
      "experimental takes prLabelTool, linkedPullRequests, moveStoredSessions, pullRequestArtifacts, itemSpendBudget, agentTurnLimit or pluginSystem, true or false",
    );
  return Object.fromEntries(entries) as Partial<ExperimentalSettings>;
}

export async function writeExperimentalSettings(
  home: string,
  change: Partial<ExperimentalSettings>,
): Promise<{ before: ExperimentalSettings; after: ExperimentalSettings }> {
  let applied = { before: experimentalSettings(home), after: experimentalSettings(home) };
  await saveSettingsSections(home, (stored) => {
    const before = storedExperimental(stored);
    const after = { ...before, ...change };
    applied = { before, after };
    return {
      experimental: {
        // Preserve stored experimental keys we no longer expose, so a code rollback can read them.
        ...experimentalTable(stored),
        [KEYS.prLabelTool]: after.prLabelTool,
        [KEYS.linkedPullRequests]: after.linkedPullRequests,
        [KEYS.moveStoredSessions]: after.moveStoredSessions,
        [KEYS.pullRequestArtifacts]: after.pullRequestArtifacts,
        [KEYS.itemSpendBudget]: after.itemSpendBudget,
        [KEYS.agentTurnLimit]: after.agentTurnLimit,
        [KEYS.pluginSystem]: after.pluginSystem,
      },
    };
  });
  return applied;
}
