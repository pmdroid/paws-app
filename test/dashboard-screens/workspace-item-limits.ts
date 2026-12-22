import { statusApi, type Screen } from "./screen";

const api = {
  ...statusApi(),
  "/api/settings/item-limits": { saved: { turns: 20, spendUsd: 100 } },
};
const ready = "#item-limit-turns";

export default [
  { name: "workspace-item-limits", path: "/workspace/item-limits", api, ready },
  {
    name: "workspace-item-limits-member",
    path: "/workspace/item-limits",
    api: {
      ...api,
      "/api/auth/session": {
        role: "member",
        workspaceId: "workspace",
        userId: "member",
        csrfToken: "fixture",
        user: { name: "Omar Haddad", email: "omar@example.com" },
        workspaces: [{ id: "workspace", name: "Acme" }],
        setup: { repositories: 2, complete: true },
      },
    },
    ready,
  },
] satisfies Screen[];
