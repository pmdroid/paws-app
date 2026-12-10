import { saveSettingsSection } from "./file";
import { readSettingSections } from "./settings-store";

export type ExperimentalSettings = { prLabelTool: boolean; linkedPullRequests: boolean };

const KEYS = {
  prLabelTool: "pr_label_tool",
  linkedPullRequests: "linked_pull_requests",
} as const;

export function experimentalSettings(home: string): ExperimentalSettings {
  const section = readSettingSections(home)["experimental"];
  const table =
    typeof section === "object" && section !== null && !Array.isArray(section)
      ? (section as Record<string, unknown>)
      : {};
  return {
    prLabelTool: table[KEYS.prLabelTool] === true,
    linkedPullRequests: table[KEYS.linkedPullRequests] === true,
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
    throw new Error("experimental takes prLabelTool or linkedPullRequests, true or false");
  return Object.fromEntries(entries) as Partial<ExperimentalSettings>;
}

export function writeExperimentalSettings(
  home: string,
  settings: ExperimentalSettings,
): Promise<void> {
  return saveSettingsSection(home, "experimental", {
    [KEYS.prLabelTool]: settings.prLabelTool,
    [KEYS.linkedPullRequests]: settings.linkedPullRequests,
  });
}
