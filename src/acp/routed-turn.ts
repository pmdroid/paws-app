import { lstatSync } from "node:fs";
import { join } from "node:path";
import { minimalAgentEnv } from "./env";

export function checkRoutedWorkspace(agent: "claude" | "codex", worktree: string) {
  const folder = join(worktree, "." + agent);
  const present = lstatSync(folder, { throwIfNoEntry: false });
  if (present && !present.isDirectory())
    throw new Error("Cannot verify the repository's agent settings.");
  const files =
    agent === "claude"
      ? ["settings.json", "settings.local.json", "agents"]
          .map((name) => join(folder, name))
          .concat(join(worktree, ".mcp.json"))
      : ["config.toml", "hooks.json", "agents"].map((name) => join(folder, name));
  if (files.some((file) => lstatSync(file, { throwIfNoEntry: false })))
    throw new Error("Repository agent settings are unavailable for a turn with a provider key.");
}

export function routedBaseEnv(source: NodeJS.ProcessEnv) {
  const env = minimalAgentEnv(source);
  for (const key of Object.keys(env))
    if (/proxy$|^SSL_CERT_|^NODE_EXTRA_CA_CERTS$|^CLAUDE_CONFIG_DIR$|^CODEX_HOME$/i.test(key))
      delete env[key];
  return env;
}
