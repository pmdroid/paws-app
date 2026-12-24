import { statusApi, type Screen } from "./screen";

export default [
  {
    name: "workspace-required-accounts",
    path: "/workspace/required-accounts",
    widths: [1440, 390],
    ready: "[data-readiness] table",
    api: {
      ...statusApi(),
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
