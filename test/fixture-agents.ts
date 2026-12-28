import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stringify } from "yaml";
import {
  loadDeploymentDefaults,
  readSettingSections,
  useMemorySettings,
  type AgentProfiles,
  type EnvSource,
} from "../src/config";
import { renderSettingsToml } from "./saved-settings";

type FileProfile = { agent: string; model: string | null; effort?: string };
type FileProfiles = Record<keyof AgentProfiles, FileProfile>;

const FIXTURE_AGENTS: AgentProfiles = {
  implementer: { agent: "claude", model: null },
  reviewer: { agent: "codex", model: null },
};

export function agentsYaml(
  profiles: Partial<FileProfiles> = {},
  presets?: Record<string, FileProfiles>,
): string {
  return stringify({
    version: 1,
    agents: { ...FIXTURE_AGENTS, ...profiles, ...(presets ? { presets } : {}) },
  });
}

// Why: Saved work and every later run of a fixture use these two models.
export const PINNED_AGENTS: AgentProfiles = {
  implementer: { agent: "claude", model: "implement-model" },
  reviewer: { agent: "codex", model: "review-model" },
};

// Why: Some Paws under test sign in only Claude, which then also reviews with another model.
export const CLAUDE_ONLY: AgentProfiles = {
  implementer: { agent: "claude", model: null },
  reviewer: { agent: "claude", model: "claude-sonnet-5-6" },
};

/* Why: The installation's own paws.yaml names the agents for work without a repository. */
export function writeInstallationAgents(
  home: string,
  profiles: Partial<FileProfiles> = {},
): string {
  const path = join(home, "paws.yaml");
  mkdirSync(home, { recursive: true });
  writeFileSync(path, agentsYaml(profiles));
  return path;
}

export function useFixtureAgents(
  home: string,
  profiles: Partial<AgentProfiles> = {},
  { text = renderSettingsToml(readSettingSections(home)), env = {} as EnvSource } = {},
): { release(): void } {
  const agentsFile = writeInstallationAgents(home, profiles);
  return useMemorySettings(home, text, { ...loadDeploymentDefaults(env), agentsFile });
}
