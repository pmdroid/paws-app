import type { PluginDefinition } from "./api";

/* Security: IDs of what ships with Paws. A package may not stand in for one of them. */
export const SHIPPED_PLUGIN_IDS: Readonly<Record<PluginDefinition["kind"], readonly string[]>> = {
  "agent-provider": ["claude", "codex", "grok", "opencode"],
  exporter: ["parquet"],
  "issue-provider": ["github", "github-issues", "jira", "linear"],
  stage: ["checks", "implement", "review"],
  "vm-provider": ["boat", "exe-dev", "hetzner", "host", "tailscale"],
};
