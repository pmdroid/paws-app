import type { PluginDefinition } from "./api";

/* Security: IDs of what ships with Paws. A package may not stand in for one of them. */
export const SHIPPED_PLUGIN_IDS: Readonly<Record<PluginDefinition["kind"], readonly string[]>> = {
  "agent-provider": ["claude", "codex", "grok", "opencode"],
  "issue-provider": ["github", "github-issues", "jira", "linear"],
  stage: ["checks", "implement", "review"],
  "vm-provider": ["boat", "exe-dev", "hetzner", "host", "tailscale"],
};

/* Why: What people can recognise as a plugin and that still ships with Paws. The built-in stages always run, so they aren't listed. */
export const BUNDLED_PLUGINS: readonly {
  id: string;
  kind: PluginDefinition["kind"];
  label: string;
}[] = [
  { id: "linear", kind: "issue-provider", label: "Linear" },
  { id: "jira", kind: "issue-provider", label: "Jira" },
  { id: "github-issues", kind: "issue-provider", label: "GitHub Issues" },
  { id: "claude", kind: "agent-provider", label: "Claude" },
  { id: "codex", kind: "agent-provider", label: "Codex" },
  { id: "opencode", kind: "agent-provider", label: "OpenCode" },
  { id: "exe-dev", kind: "vm-provider", label: "exe.dev" },
  { id: "boat", kind: "vm-provider", label: "Boat" },
  { id: "hetzner", kind: "vm-provider", label: "Hetzner" },
];
