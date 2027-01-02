import type { PluginDefinition } from "./api";

/* Security: IDs of Paws' own plugins, whether they still ship with Paws or not. No other package may use one. */
export const SHIPPED_PLUGIN_IDS: Readonly<Record<PluginDefinition["kind"], readonly string[]>> = {
  "secrets-provider": ["1password"],
  "model-catalog": ["models-dev"],
  "inference-provider": ["anthropic", "google-ai-plan", "openai", "opencode-console", "openrouter"],
  "agent-tool": ["rule-suggestions"],
  "agent-provider": ["claude", "codex", "grok", "opencode"],
  "code-host": ["github"],
  "connected-app": ["hoot"],
  language: ["javascript", "python", "go", "rust", "ruby"],
  exporter: ["alert-chat", "alert-email", "opentelemetry", "parquet"],
  "issue-provider": ["github", "github-issues", "jira", "linear"],
  stage: ["checks", "implement", "review", "rulecheck"],
  "vm-provider": ["boat", "exe-dev", "hetzner", "host"],
  network: ["auto", "direct", "tailscale"],
  extension: [
    "accessibility",
    "agent-pictures",
    "ci-main",
    "findings",
    "high-risk",
    "issue-match",
    "mcp",
    "mcp-access",
    "page-speed",
    "pylon",
    "screenshots",
    "security-scan",
    "sentry",
    "workflows",
  ],
};

export type MovedPlugin = Readonly<{
  kind: PluginDefinition["kind"];
  id: string;
  label: string;
  package: string;
  /* Security: The exact version Paws offers and its SHA-512 on npm. Null until the package is published. */
  release: Readonly<{ version: string; integrity: string }> | null;
  /* Why: A plugin that isn't installed can't say which others it works with, and an agent needs a provider from its first turn. */
  setup?: "host" | "tracker";
  catalogIcon?:
    | "code"
    | "branch"
    | "workflow"
    | "chart"
    | "bot"
    | "terminal"
    | "server"
    | "cloud"
    | "webhook"
    | "audio"
    | "database";
  setupIcon?: "burst" | "code" | "frame";
  usualProvider?: string;
  usesCatalog?: true;
  agents?: readonly string[];
}>;

/* Security: Paws' own plugins that have a package. Only that package may use the ID, also after Paws stops shipping its copy. */
export const MOVED_PLUGINS: readonly MovedPlugin[] = [
  {
    kind: "language",
    id: "javascript",
    label: "JavaScript and TypeScript",
    package: "@pmdroid/paws-plugin-language-javascript",
    release: null,
  },
  {
    kind: "language",
    id: "python",
    label: "Python",
    package: "@pmdroid/paws-plugin-language-python",
    release: null,
  },
  {
    kind: "language",
    id: "go",
    label: "Go",
    package: "@pmdroid/paws-plugin-language-go",
    release: null,
  },
  {
    kind: "language",
    id: "rust",
    label: "Rust",
    package: "@pmdroid/paws-plugin-language-rust",
    release: null,
  },
  {
    kind: "language",
    id: "ruby",
    label: "Ruby",
    package: "@pmdroid/paws-plugin-language-ruby",
    release: null,
  },

  {
    kind: "exporter",
    id: "alert-chat",
    label: "Budget alerts for chat",
    package: "@pmdroid/paws-plugin-alert-chat",
    release: null,
  },
  {
    kind: "exporter",
    id: "alert-email",
    label: "Budget alerts by email",
    package: "@pmdroid/paws-plugin-alert-email",
    release: null,
  },
  {
    kind: "agent-tool",
    id: "rule-suggestions",
    label: "Rule suggestions",
    package: "@pmdroid/paws-plugin-rule-suggestions",
    release: null,
  },
  {
    kind: "extension",
    id: "accessibility",
    label: "Accessibility",
    package: "@pmdroid/paws-plugin-accessibility",
    release: null,
  },
  {
    kind: "extension",
    id: "screenshots",
    label: "Screenshot comparison",
    package: "@pmdroid/paws-plugin-screenshots",
    release: null,
  },
  {
    kind: "extension",
    id: "page-speed",
    label: "Page speed",
    package: "@pmdroid/paws-plugin-page-speed",
    release: null,
  },
  {
    kind: "extension",
    id: "security-scan",
    label: "Security scan",
    package: "@pmdroid/paws-plugin-security-scan",
    release: null,
  },
  {
    kind: "extension",
    id: "high-risk",
    label: "High-risk files",
    package: "@pmdroid/paws-plugin-high-risk",
    release: null,
  },
  {
    kind: "extension",
    id: "agent-pictures",
    label: "Agent pictures",
    package: "@pmdroid/paws-plugin-agent-pictures",
    release: null,
  },
  {
    kind: "extension",
    id: "findings",
    label: "Findings",
    package: "@pmdroid/paws-plugin-findings",
    release: null,
  },
  {
    kind: "extension",
    id: "workflows",
    label: "Workflows",
    package: "@pmdroid/paws-plugin-workflows",
    release: null,
  },
  {
    kind: "extension",
    id: "issue-match",
    label: "Issue match",
    package: "@pmdroid/paws-plugin-issue-match",
    release: null,
  },
  {
    kind: "extension",
    id: "pylon",
    label: "Pylon",
    package: "@pmdroid/paws-plugin-pylon",
    release: null,
  },
  {
    kind: "network",
    id: "tailscale",
    label: "Tailscale",
    package: "@pmdroid/paws-plugin-tailscale",
    release: null,
  },
  {
    kind: "secrets-provider",
    id: "1password",
    label: "1Password",
    package: "@pmdroid/paws-plugin-1password",
    release: null,
  },
  {
    kind: "extension",
    id: "mcp",
    label: "MCP servers",
    package: "@pmdroid/paws-plugin-mcp",
    release: null,
  },
  {
    kind: "extension",
    id: "mcp-access",
    label: "MCP access",
    package: "@pmdroid/paws-plugin-mcp-access",
    release: null,
  },
  {
    kind: "extension",
    id: "ci-main",
    label: "Default branch CI",
    package: "@pmdroid/paws-plugin-ci-main",
    release: null,
  },
  {
    kind: "extension",
    id: "sentry",
    label: "Sentry",
    package: "@pmdroid/paws-plugin-sentry",
    release: null,
  },
  {
    kind: "exporter",
    id: "parquet",
    catalogIcon: "database",
    label: "Cost export",
    package: "@pmdroid/paws-plugin-cost-export",
    release: null,
  },
  {
    kind: "exporter",
    id: "opentelemetry",
    catalogIcon: "audio",
    label: "OpenTelemetry",
    package: "@pmdroid/paws-plugin-opentelemetry",
    release: null,
  },
  {
    kind: "code-host",
    id: "github",
    catalogIcon: "code",
    setup: "host",
    label: "GitHub",
    package: "@pmdroid/paws-plugin-github",
    release: null,
  },
  {
    kind: "connected-app",
    id: "hoot",
    catalogIcon: "webhook",
    label: "Hoot",
    package: "@pmdroid/paws-plugin-hoot",
    release: null,
  },
  {
    kind: "vm-provider",
    id: "boat",
    catalogIcon: "server",
    label: "Boat",
    package: "@pmdroid/paws-plugin-boat",
    release: null,
  },
  {
    kind: "vm-provider",
    id: "exe-dev",
    catalogIcon: "terminal",
    label: "exe.dev",
    package: "@pmdroid/paws-plugin-exe-dev",
    release: null,
  },
  {
    kind: "vm-provider",
    id: "hetzner",
    catalogIcon: "cloud",
    label: "Hetzner",
    package: "@pmdroid/paws-plugin-hetzner",
    release: null,
  },
  {
    kind: "issue-provider",
    id: "github-issues",
    catalogIcon: "branch",
    label: "GitHub Issues",
    package: "@pmdroid/paws-plugin-github-issues",
    release: null,
  },
  {
    kind: "issue-provider",
    id: "jira",
    catalogIcon: "workflow",
    label: "Jira",
    package: "@pmdroid/paws-plugin-jira",
    release: null,
  },
  {
    kind: "issue-provider",
    id: "linear",
    catalogIcon: "chart",
    setup: "tracker",
    label: "Linear",
    package: "@pmdroid/paws-plugin-linear",
    release: null,
  },
  {
    kind: "agent-provider",
    id: "claude",
    catalogIcon: "bot",
    label: "Claude",
    package: "@pmdroid/paws-plugin-claude",
    release: null,
    setupIcon: "burst",
    usualProvider: "anthropic",
  },
  {
    kind: "agent-provider",
    id: "codex",
    catalogIcon: "terminal",
    label: "Codex",
    package: "@pmdroid/paws-plugin-codex",
    release: null,
    setupIcon: "code",
    usualProvider: "openai",
  },
  {
    kind: "agent-provider",
    id: "opencode",
    label: "OpenCode",
    package: "@pmdroid/paws-plugin-opencode",
    release: null,
    setupIcon: "frame",
    usualProvider: "opencode-console",
  },
  {
    kind: "model-catalog",
    id: "models-dev",
    label: "models.dev",
    package: "@pmdroid/paws-plugin-models-dev",
    release: null,
  },
  {
    kind: "inference-provider",
    id: "anthropic",
    usesCatalog: true,
    label: "Anthropic",
    package: "@pmdroid/paws-plugin-anthropic",
    release: null,
    agents: ["claude", "opencode"],
  },
  {
    kind: "inference-provider",
    id: "openai",
    usesCatalog: true,
    label: "OpenAI",
    package: "@pmdroid/paws-plugin-openai",
    release: null,
    agents: ["codex", "opencode"],
  },
  {
    kind: "inference-provider",
    id: "openrouter",
    label: "OpenRouter",
    package: "@pmdroid/paws-plugin-openrouter",
    release: null,
    agents: ["claude", "codex", "opencode"],
  },
  {
    kind: "inference-provider",
    id: "opencode-console",
    label: "OpenCode Console",
    package: "@pmdroid/paws-plugin-opencode-console",
    release: null,
    agents: ["opencode"],
  },
  {
    kind: "inference-provider",
    id: "google-ai-plan",
    label: "Google AI plan",
    package: "@pmdroid/paws-plugin-google-ai-plan",
    release: null,
    agents: ["opencode"],
  },
];

/* Why: The agent that people use this provider's plan login with. */
/* Why: This is the first suggestion in helper setup. It does not install a plugin or select a model. */
export const DEFAULT_HELPER_PROVIDER = {
  name: "openrouter",
  label: shippedPluginLabel("inference-provider", "openrouter"),
} as const;

export const usualAgentOf = (provider: string) =>
  MOVED_PLUGINS.find(
    (plugin) => plugin.kind === "agent-provider" && plugin.usualProvider === provider,
  );

/* Why: A plugin that isn't installed can't say its own name. */
export function shippedPluginLabel(kind: MovedPlugin["kind"], id: string): string {
  return MOVED_PLUGINS.find((plugin) => plugin.kind === kind && plugin.id === id)?.label ?? id;
}

function setupProvider(preset: "host" | "tracker") {
  const { kind, id, label } = MOVED_PLUGINS.find((p) => p.setup === preset)!;
  return { id: kind + ":" + id, label, name: id };
}

export const SETUP_PROVIDERS = { host: setupProvider("host"), tracker: setupProvider("tracker") };
