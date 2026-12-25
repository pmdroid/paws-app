import type { PluginDefinition } from "./api";

/* Security: IDs of what ships with Paws. A package may not stand in for one of them. */
export const SHIPPED_PLUGIN_IDS: Readonly<Record<PluginDefinition["kind"], readonly string[]>> = {
  "agent-provider": ["claude", "codex", "grok", "opencode"],
  "issue-provider": ["github", "github-issues", "jira", "linear"],
  stage: ["checks", "implement", "review"],
  "vm-provider": ["boat", "exe-dev", "hetzner", "host", "tailscale"],
};

/* Security: Built-ins that have their own package, by kind and ID. Only that package may replace the bundled copy. */
export const MOVED_PLUGINS: Readonly<
  Partial<Record<PluginDefinition["kind"], Readonly<Record<string, string>>>>
> = {
  "issue-provider": { jira: "@pmdroid/paws-plugin-jira" },
};
