import { existsSync } from "node:fs";
import { sep } from "node:path";
import { stringify } from "yaml";
import {
  loadDeploymentDefaults,
  readSettingSections,
  useMemorySettings,
  type AgentProfiles,
  type EnvSource,
} from "../src/config";
import { readMirrorRepositoryConfig, type RepositoryConfig } from "../src/repository-config";
import { renderSettingsToml } from "./saved-settings";

type FileProfile = { agent: string; provider?: string; model: string | null; effort?: string };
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
    vm: { providers: ["host"] },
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

const agentsByHome = new Map<string, AgentProfiles>();

/* Why: Most fixture repositories are not cloned or have no paws.yaml, and work can't start without its agents. A
 * repository that names agents keeps them. */
export async function fixtureRepositoryConfig(
  mirror: string,
  commit?: string,
): Promise<RepositoryConfig> {
  const file = await readMirrorRepositoryConfig(mirror, undefined, commit);
  const readable = existsSync(mirror) && file.kind !== "unavailable";
  if (file.agents || (file.error && !file.missing && readable)) return file;
  delete file.error;
  delete file.missing;
  delete file.kind;
  const home = [...agentsByHome.keys()].find((path) => mirror.startsWith(path + sep));
  file.agents = (home && agentsByHome.get(home)) || FIXTURE_AGENTS;
  return file;
}

export function useFixtureAgents(
  home: string,
  profiles: Partial<AgentProfiles> = {},
  { text = renderSettingsToml(readSettingSections(home)), env = {} as EnvSource } = {},
): { release(): void } {
  agentsByHome.set(home, { ...FIXTURE_AGENTS, ...profiles });
  const settings = useMemorySettings(home, text, loadDeploymentDefaults(env));
  return {
    release() {
      agentsByHome.delete(home);
      settings.release();
    },
  };
}
