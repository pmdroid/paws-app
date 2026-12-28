import { bundledAgents } from "../installed-agents-fixture";
import { statusApi, type Screen } from "./screen";

const key = (name: string, label: string, state: string, agents: string[]) => ({
  name,
  label,
  saved: state !== "missing",
  state,
  agents,
});

const payer = {
  payer: "member",
  machines: true,
  keys: [
    key("anthropic", "Anthropic", "ready", ["Claude", "OpenCode"]),
    key("openai", "OpenAI", "missing", ["Codex", "OpenCode"]),
  ],
  oldKeys: [],
};

const screens = [
  {
    name: "workspace-required-accounts",
    path: "/workspace/required-accounts",
    widths: [1440, 390],
    ready: "#work-payer-settings fieldset, [data-readiness] table",
    api: {
      ...statusApi(),
      "/api/runners/agent-accounts/payer": payer,
      "/api/settings/required-accounts": {
        requirements: { claude: "subscription", codex: "either" },
        suggested: ["claude", "codex"],
        members: [
          { name: "Aisha Khan", states: { claude: "ready", codex: "ready" } },
          { name: "Bo Lindqvist", states: { claude: "wrong_type", codex: "ready" } },
          { name: "Mei Tanaka", states: { claude: "ready", codex: "expired" } },
          { name: "Tomas Rivera", states: { claude: "missing", codex: "missing" } },
        ],
      },
    },
  },
] satisfies Screen[];

export default [
  ...screens,
  {
    ...screens[0]!,
    name: "workspace-required-accounts-workspace-pays",
    api: {
      ...screens[0]!.api,
      "/api/runners/agent-accounts/payer": {
        ...payer,
        payer: "workspace",
        keys: [
          key("anthropic", "Anthropic", "ready", ["Claude", "OpenCode"]),
          key("openai", "OpenAI", "refused", ["Codex", "OpenCode"]),
          key("openrouter", "OpenRouter", "off", ["Claude", "Codex", "OpenCode"]),
        ],
        oldKeys: [{ id: "A9", agent: "codex", label: "Workspace API key" }],
      },
    },
  },
  {
    ...screens[0]!,
    name: "workspace-required-accounts-plugin-missing",
    api: {
      ...screens[0]!.api,
      "/api/agents": {
        admin: true,
        agents: bundledAgents.filter((agent) => agent.id !== "codex"),
      },
    },
  },
  {
    ...screens[0]!,
    name: "workspace-required-accounts-none",
    ready: "#work-payer-settings [data-no-agent]",
    api: {
      ...screens[0]!.api,
      "/api/agents": { admin: true, agents: [] },
      "/api/runners/agent-accounts/payer": { ...payer, keys: [] },
      "/api/settings/required-accounts": {
        ...screens[0]!.api["/api/settings/required-accounts"],
        requirements: {},
      },
    },
  },
] satisfies Screen[];
