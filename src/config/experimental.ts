import { saveSettingsSections } from "./file";
import { readSettingSections, type SettingSections } from "./settings-store";

export type ExperimentalSettings = {
  prLabelTool: boolean;
  linkedPullRequests: boolean;
  moveStoredSessions: boolean;
  mcpServers: boolean;
};

const KEYS = {
  prLabelTool: "pr_label_tool",
  linkedPullRequests: "linked_pull_requests",
  moveStoredSessions: "move_stored_sessions",
  mcpServers: "mcp_servers",
} as const;

export function experimentalSettings(home: string): ExperimentalSettings {
  return storedExperimental(readSettingSections(home));
}

export function storedExperimental(sections: SettingSections): ExperimentalSettings {
  const section = sections["experimental"];
  const table =
    typeof section === "object" && section !== null && !Array.isArray(section)
      ? (section as Record<string, unknown>)
      : {};
  return {
    prLabelTool: table[KEYS.prLabelTool] === true,
    linkedPullRequests: table[KEYS.linkedPullRequests] === true,
    moveStoredSessions: table[KEYS.moveStoredSessions] === true,
    mcpServers: table[KEYS.mcpServers] === true,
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
      "experimental takes prLabelTool, linkedPullRequests, moveStoredSessions or mcpServers, true or false",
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
        [KEYS.prLabelTool]: after.prLabelTool,
        [KEYS.linkedPullRequests]: after.linkedPullRequests,
        [KEYS.moveStoredSessions]: after.moveStoredSessions,
        [KEYS.mcpServers]: after.mcpServers,
      },
    };
  });
  return applied;
}
