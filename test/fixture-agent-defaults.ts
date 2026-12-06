import {
  loadDeploymentDefaults,
  readSettingSections,
  useMemorySettings,
  writeAgentSettings as saveAgentSettings,
  type AgentSettings,
  type AgentProfile,
} from "../src/config";
import { renderSettingsToml } from "./saved-settings";

export async function writeAgentSettings(home: string, settings: AgentSettings): Promise<void> {
  const { implementer, reviewer } = settings.defaults;
  useMemorySettings(home, renderSettingsToml(readSettingSections(home)), {
    ...loadDeploymentDefaults({}),
    profiles: { implementer, reviewer },
  });
  await saveAgentSettings(home, settings);
}

export function useFixtureSettings(home: string, text: string) {
  const { agents } = Bun.TOML.parse(text) as {
    agents?: { implementer?: AgentProfile["agent"]; defaults?: Partial<AgentSettings["defaults"]> };
  };
  const defaults = loadDeploymentDefaults({});
  for (const role of ["implementer", "reviewer"] as const) {
    const profile = agents?.defaults?.[role];
    if (profile) defaults.profiles[role] = { ...profile, model: profile.model ?? null };
  }
  if (agents?.implementer && !agents.defaults?.implementer)
    defaults.profiles.implementer.agent = agents.implementer;
  return useMemorySettings(home, text, defaults);
}
