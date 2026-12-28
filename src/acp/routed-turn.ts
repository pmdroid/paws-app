import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { agentRunner } from "../plugins";
import { AGENT_HOME_VARIABLES } from "./access-profiles";
import { minimalAgentEnv } from "./env";

export function checkRoutedWorkspace(agent: string, worktree: string) {
  const settings = agentRunner(agent)?.route.refusedSettings ?? [];
  const folders = new Set(settings.map((path) => dirname(path)).filter((path) => path !== "."));
  for (const folder of folders) {
    const present = lstatSync(join(worktree, folder), { throwIfNoEntry: false });
    if (present && !present.isDirectory())
      throw new Error("Cannot verify the repository's agent settings.");
  }
  if (settings.some((path) => lstatSync(join(worktree, path), { throwIfNoEntry: false })))
    throw new Error("Repository agent settings are unavailable for a turn with a provider key.");
}

export function routedBaseEnv(source: NodeJS.ProcessEnv) {
  const env = minimalAgentEnv(source);
  for (const key of Object.keys(env))
    if (
      /proxy$|^SSL_CERT_|^NODE_EXTRA_CA_CERTS$/i.test(key) ||
      AGENT_HOME_VARIABLES.some(({ name }) => name === key)
    )
      delete env[key];
  return env;
}
