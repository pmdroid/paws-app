import { bundledAgents } from "../installed-agents-fixture";
import { providerKey } from "../provider-key-fixture";
import { statusApi, type Screen } from "./screen";

const payer = {
  payer: "member",
  machines: true,
  keys: [
    providerKey("anthropic", "ready", ["Claude", "OpenCode"]),
    providerKey("openai", "missing", ["Codex", "OpenCode"]),
  ],
};

const screens = [
  {
    name: "workspace-required-accounts",
    path: "/workspace/agent-accounts",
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
    name: "workspace-required-accounts-add",
    async act(page) {
      await page.locator('#work-payer-settings [data-key-action="add"]').click();
      await page.locator('#work-payer-settings input[type="password"]').first().waitFor();
    },
  },
  {
    ...screens[0]!,
    name: "workspace-required-accounts-workspace-pays",
    api: {
      ...screens[0]!.api,
      "/api/runners/agent-accounts/payer": {
        ...payer,
        payer: "workspace",
        keys: [
          providerKey("anthropic", "used-up", ["Claude", "OpenCode"]),
          providerKey("openai", "refused", ["Codex", "OpenCode"]),
          providerKey("openrouter", "off", ["Claude", "Codex", "OpenCode"]),
        ],
      },
    },
  },
  {
    ...screens[0]!,
    name: "workspace-required-accounts-confirm",
    widths: [1440, 1024, 390],
    act: async (page) => {
      await page.getByRole("button", { name: "Let the workspace pay" }).click();
      await page.getByRole("alert").getByRole("button", { name: "Cancel" }).waitFor();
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
