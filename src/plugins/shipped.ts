import type { PluginDefinition } from "./api";

/* Security: IDs of what ships with Paws. A package may not stand in for one of them. */
export const SHIPPED_PLUGIN_IDS: Readonly<Record<PluginDefinition["kind"], readonly string[]>> = {
  "agent-provider": ["claude", "codex", "grok", "opencode"],
  "code-host": ["github"],
  "connected-app": ["hoot"],
  exporter: ["opentelemetry", "parquet"],
  "issue-provider": ["github", "github-issues", "jira", "linear"],
  stage: ["checks", "implement", "review"],
  "vm-provider": ["boat", "exe-dev", "hetzner", "host", "tailscale"],
};

export type MovedPlugin = Readonly<{
  kind: PluginDefinition["kind"];
  id: string;
  label: string;
  package: string;
  /* Security: The exact version Paws offers and its SHA-512 on npm. Null until the package is published. */
  release: Readonly<{ version: string; integrity: string }> | null;
}>;

/* Security: Built-ins that have their own package. Only that package may replace the bundled copy. An entry stays here after Paws stops shipping its copy. */
export const MOVED_PLUGINS: readonly MovedPlugin[] = [
  {
    kind: "exporter",
    id: "parquet",
    label: "Cost export",
    package: "@pmdroid/paws-plugin-cost-export",
    release: null,
  },
  {
    kind: "exporter",
    id: "opentelemetry",
    label: "OpenTelemetry",
    package: "@pmdroid/paws-plugin-opentelemetry",
    release: null,
  },
  {
    kind: "code-host",
    id: "github",
    label: "GitHub",
    package: "@pmdroid/paws-plugin-github",
    release: null,
  },
  {
    kind: "connected-app",
    id: "hoot",
    label: "Hoot",
    package: "@pmdroid/paws-plugin-hoot",
    release: null,
  },
  {
    kind: "vm-provider",
    id: "boat",
    label: "Boat",
    package: "@pmdroid/paws-plugin-boat",
    release: null,
  },
  {
    kind: "vm-provider",
    id: "exe-dev",
    label: "exe.dev",
    package: "@pmdroid/paws-plugin-exe-dev",
    release: null,
  },
  {
    kind: "vm-provider",
    id: "hetzner",
    label: "Hetzner",
    package: "@pmdroid/paws-plugin-hetzner",
    release: null,
  },
  {
    kind: "issue-provider",
    id: "github-issues",
    label: "GitHub Issues",
    package: "@pmdroid/paws-plugin-github-issues",
    release: null,
  },
  {
    kind: "issue-provider",
    id: "jira",
    label: "Jira",
    package: "@pmdroid/paws-plugin-jira",
    release: null,
  },
  {
    kind: "issue-provider",
    id: "linear",
    label: "Linear",
    package: "@pmdroid/paws-plugin-linear",
    release: null,
  },
  {
    kind: "agent-provider",
    id: "claude",
    label: "Claude",
    package: "@pmdroid/paws-plugin-claude",
    release: null,
  },
  {
    kind: "agent-provider",
    id: "codex",
    label: "Codex",
    package: "@pmdroid/paws-plugin-codex",
    release: null,
  },
  {
    kind: "agent-provider",
    id: "opencode",
    label: "OpenCode",
    package: "@pmdroid/paws-plugin-opencode",
    release: null,
  },
];

/* Why: What people can recognise as a plugin and that still ships with Paws. The built-in stages always run, so they aren't listed. */
export const BUNDLED_PLUGINS: readonly {
  id: string;
  kind: PluginDefinition["kind"];
  label: string;
}[] = [
  { id: "github", kind: "code-host", label: "GitHub" },
  { id: "linear", kind: "issue-provider", label: "Linear" },
  { id: "hoot", kind: "connected-app", label: "Hoot" },
  { id: "jira", kind: "issue-provider", label: "Jira" },
  { id: "github-issues", kind: "issue-provider", label: "GitHub Issues" },
  { id: "claude", kind: "agent-provider", label: "Claude" },
  { id: "codex", kind: "agent-provider", label: "Codex" },
  { id: "opencode", kind: "agent-provider", label: "OpenCode" },
  { id: "exe-dev", kind: "vm-provider", label: "exe.dev" },
  { id: "boat", kind: "vm-provider", label: "Boat" },
  { id: "hetzner", kind: "vm-provider", label: "Hetzner" },
  { id: "parquet", kind: "exporter", label: "Cost export" },
  { id: "opentelemetry", kind: "exporter", label: "OpenTelemetry" },
];
