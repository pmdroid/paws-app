import { api, type RouteEntry } from "./entry";
import { SETTINGS_STORAGE_CLEANUP_ROUTES } from "./settings-storage-cleanup";

export const SETTINGS_ROUTES: RouteEntry[] = [
  api("*", "/api/settings/*", "preserved", "src/settings"),
  ...[
    "agents",
    "agent-updates",
    "alerts",
    "brief",
    "brief/preview",
    "findings",
    "hooks",
    "issue-vm",
    "splits",
    "planning",
    "experimental",
    "linear-session",
    "vm-sizes",
    "merging",
    "skills",
    "time-limits",
    "github-access",
    "storage",
  ].map((page) =>
    api(
      page === "brief/preview" ? "POST" : "GET PUT",
      `/api/settings/${page}`,
      "preserved",
      "src/settings",
      {
        sample: `/api/settings/${page}`,
      },
    ),
  ),
  api("GET", "/api/settings/alerts/slack-channels", "preserved", "src/settings", {
    sample: "/api/settings/alerts/slack-channels",
    member: 403,
  }),
  api("POST", "/api/settings/alerts/test", "preserved", "src/settings", {
    sample: "/api/settings/alerts/test",
    member: 403,
  }),
  api("GET", "/api/settings/item-limits", "preserved", "src/settings", {
    sample: "/api/settings/item-limits",
    member: 200,
  }),
  api("PUT", "/api/settings/item-limits", "preserved", "src/settings", {
    sample: "/api/settings/item-limits",
    member: 403,
  }),
  api("GET", "/api/settings/closeout-summary", "preserved", "src/settings", {
    sample: "/api/settings/closeout-summary",
  }),
  api("GET", "/api/settings/runner-packages", "preserved", "src/settings"),
  api("GET", "/api/settings/issue-vm/members", "preserved", "src/issue-vm", {
    sample: "/api/settings/issue-vm/members",
    member: 200,
  }),
  api("POST", "/api/settings/issue-vm/grants", "preserved", "src/issue-vm", {
    sample: "/api/settings/issue-vm/grants",
  }),
  api("GET PUT", "/api/settings/issue-vm/spend", "preserved", "src/issue-vm", {
    sample: "/api/settings/issue-vm/spend",
    member: 200,
  }),
  api("DELETE", "/api/settings/issue-vm/grants/:id", "preserved", "src/issue-vm", {
    sample: "/api/settings/issue-vm/grants/01HZY",
  }),
  api("GET PUT DELETE", "/api/settings/runner-vm-keys", "preserved", "src/settings", {
    sample: "/api/settings/runner-vm-keys",
  }),
  api("POST", "/api/settings/linear-client/webhook-secret", "canonical", "src/settings"),
  api("POST", "/api/settings/linear-client", "canonical", "src/settings"),
  api("GET PUT", "/api/settings/vm-providers", "preserved", "src/settings", {
    sample: "/api/settings/vm-providers",
  }),
  api("POST", "/api/settings/vm-providers/check", "preserved", "src/settings", {
    sample: "/api/settings/vm-providers/check",
  }),
  api("GET", "/api/settings/doctor", "canonical", "src/doctor", {
    sample: "/api/settings/doctor",
  }),
  api("POST", "/api/settings/storage/check", "preserved", "src/settings", {
    sample: "/api/settings/storage/check",
  }),
  api("GET PUT", "/api/settings/telemetry", "canonical", "src/settings", {
    sample: "/api/settings/telemetry",
  }),
  api("POST", "/api/settings/telemetry/check", "canonical", "src/settings", {
    sample: "/api/settings/telemetry/check",
  }),
  api("GET POST", "/api/settings/webhooks", "canonical", "src/workspace-webhooks", {
    sample: "/api/settings/webhooks",
    member: 403,
  }),
  api("DELETE", "/api/settings/webhooks/:id", "canonical", "src/workspace-webhooks", {
    via: "/api/settings/webhooks",
  }),
  api("POST", "/api/settings/webhooks/:id/:action", "canonical", "src/workspace-webhooks", {
    via: "/api/settings/webhooks",
  }),
  api("GET", "/api/settings/mcp-servers", "canonical", "src/settings", {
    sample: "/api/settings/mcp-servers",
  }),
  api("GET PUT DELETE", "/api/settings/mcp-servers/:id", "canonical", "src/settings", {
    sample: "/api/settings/mcp-servers/sentry",
  }),
  api("POST", "/api/settings/mcp-servers/:id/refresh", "canonical", "src/settings", {
    sample: "/api/settings/mcp-servers/sentry/refresh",
  }),
  api("GET PUT DELETE", "/api/settings/mcp-servers/:id/connection", "canonical", "src/settings", {
    sample: "/api/settings/mcp-servers/sentry/connection",
  }),
  api("POST", "/api/settings/mcp-servers/:id/connection/refresh", "canonical", "src/settings", {
    sample: "/api/settings/mcp-servers/sentry/connection/refresh",
  }),
  api("POST", "/api/settings/mcp-servers/:id/connection/test", "canonical", "src/settings", {
    sample: "/api/settings/mcp-servers/sentry/connection/test",
  }),
  api("GET PUT", "/api/settings/datadog", "canonical", "src/settings", {
    sample: "/api/settings/datadog",
  }),
  api("POST", "/api/settings/datadog/test", "canonical", "src/settings", {
    sample: "/api/settings/datadog/test",
  }),
  api("GET", "/api/settings/connections", "canonical", "src/settings", {
    sample: "/api/settings/connections",
  }),
  api("GET DELETE", "/api/settings/connections/:id", "canonical", "src/settings", {
    sample: "/api/settings/connections/01M9PMDF0GH5QVAHTMZNWFT83S",
  }),
  api("POST", "/api/settings/connections/installations/:source", "canonical", "src/settings", {
    sample: "/api/settings/connections/installations/linear",
  }),
  api("GET POST", "/api/settings/aws", "canonical", "src/settings", {
    sample: "/api/settings/aws",
  }),
  api("POST", "/api/settings/aws/setup", "canonical", "src/settings", {
    sample: "/api/settings/aws/setup",
  }),
  api("DELETE", "/api/settings/aws/:id", "canonical", "src/settings", {
    sample: "/api/settings/aws/01M9PMDF0GH5QVAHTMZNWFT83S",
  }),
  api("GET PUT", "/api/settings/slack-model", "canonical", "src/settings", {
    sample: "/api/settings/slack-model",
  }),
  api("PUT DELETE", "/api/settings/slack-model/key", "canonical", "src/settings", {
    sample: "/api/settings/slack-model/key",
  }),
  api("POST", "/api/settings/slack-model/check", "canonical", "src/settings", {
    sample: "/api/settings/slack-model/check",
  }),
  api("PUT", "/api/settings/slack-model/activation", "canonical", "src/settings", {
    sample: "/api/settings/slack-model/activation",
  }),
  api("GET", "/api/settings/storage-usage", "preserved", "src/settings", {
    sample: "/api/settings/storage-usage",
  }),
  api("POST", "/api/settings/storage-usage/refresh", "preserved", "src/settings", {
    sample: "/api/settings/storage-usage/refresh",
  }),
  api("GET PUT", "/api/settings/model-prices", "canonical", "src/infra-costs", {
    sample: "/api/settings/model-prices",
    member: 403,
  }),
  api("GET PUT", "/api/settings/runner-prices", "canonical", "src/infra-costs", {
    sample: "/api/settings/runner-prices",
    member: 403,
  }),
  ...(
    [
      ["GET PUT", "/api/settings/cost-export"],
      ["POST", "/api/settings/cost-export/check"],
      ["POST", "/api/settings/cost-export/run"],
      ["GET", "/api/settings/cost-export/runs"],
    ] as const
  ).map(([method, path]) =>
    api(method, path, "canonical", "src/cost-export", { sample: path, member: 403 }),
  ),
  ...SETTINGS_STORAGE_CLEANUP_ROUTES,
  api("POST", "/api/settings/probes/collect", "canonical", "src/probe-collector", {
    sample: "/api/settings/probes/collect",
  }),
  api("GET PUT", "/api/settings/slack-app", "delegated", "src/slack"),
];
