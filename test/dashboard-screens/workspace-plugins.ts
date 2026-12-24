import { statusApi, type Screen } from "./screen";
export default [
  {
    name: "workspace-plugins",
    path: "/workspace/plugins",
    widths: [1440, 390],
    ready: "#plugin-settings [aria-label=Count]",
    api: {
      ...statusApi(),
      "/api/auth/session": {
        role: "admin",
        pluginSystem: true,
        workspaceId: "workspace",
        userId: "admin",
        csrfToken: "",
        user: { name: "Aisha Khan", email: "aisha@example.com" },
        workspaces: [{ id: "workspace", name: "Acme" }],
        setup: { repositories: 1, complete: true },
      },
      "/api/settings/plugins": {
        admin: true,
        revision: 1,
        repositories: ["acme/web"],
        entries: [
          {
            id: "vm-provider:sample",
            version: "1.0.0",
            schemaVersion: 1,
            schema: {
              type: "object",
              properties: {
                allow: { type: "boolean", title: "Make new VMs here" },
                count: { type: "integer", minimum: 1 },
                region: { type: "string", enum: ["Europe", "USA"] },
              },
            },
            workspace: { count: 3 },
            defaults: { allow: true, count: 2, region: "Europe" },
            effective: { allow: true, count: 3, region: "Europe" },
            sources: { count: "workspace", allow: "default", region: "default" },
            bindings: [{ id: "access", version: 1 }],
            canCheck: true,
          },
        ],
      },
      "/api/settings/vm-providers": { plugins: [], tailscale: { set: false }, nextCheckAt: null },
    },
  },
] satisfies Screen[];
