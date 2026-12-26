import { api, type RouteEntry } from "./entry";

export const SETTINGS_ROUTES: RouteEntry[] = [
  api("GET PUT POST DELETE", "/api/settings/helpers", "canonical", "src/helper-models", {
    view: "agents",
    sample: "/api/settings/helpers",
    member: 403,
  }),
  api("GET PUT", "/api/settings/required-accounts", "canonical", "src/settings", {
    sample: "/api/settings/required-accounts",
    member: 403,
  }),
  api("GET", "/api/settings/plugins", "canonical", "src/settings", {
    sample: "/api/settings/plugins",
    member: 404,
  }),
  api("PUT POST DELETE", "/api/settings/plugins", "canonical", "src/settings", {
    sample: "/api/settings/plugins",
    member: 403,
  }),
  api("GET POST DELETE", "/api/settings/plugin-packages", "canonical", "src/plugin-packages", {
    sample: "/api/settings/plugin-packages",
    member: 403,
  }),
  api("*", "/api/settings/*", "preserved", "src/settings"),
  ...[
    "agents",
    "agent-updates",
    "brief",
    "brief/preview",
    "findings",
    "hooks",
    "issue-vm",
    "experimental",
    "linear-session",
    "merging",
    "skills",
    "time-limits",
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
  api("GET", "/api/settings/item-limits", "preserved", "src/settings", {
    sample: "/api/settings/item-limits",
    member: 200,
  }),
  api("PUT", "/api/settings/item-limits", "preserved", "src/settings", {
    sample: "/api/settings/item-limits",
    member: 403,
  }),
  api("GET", "/api/settings/closeout-summary", "removed", "src/settings", {
    via: null,
    sample: "/api/settings/closeout-summary",
  }),
  api("GET", "/api/settings/issue-vm/members", "preserved", "src/issue-vm", {
    sample: "/api/settings/issue-vm/members",
    member: 200,
  }),
  api("POST", "/api/settings/issue-vm/grants", "preserved", "src/issue-vm", {
    sample: "/api/settings/issue-vm/grants",
  }),
  api("GET", "/api/settings/issue-vm/debug", "canonical", "src/server", {
    sample: "/api/settings/issue-vm/debug",
    member: 403,
  }),
  api("POST", "/api/settings/issue-vm/debug", "canonical", "src/server"),
  api("GET PUT", "/api/settings/issue-vm/provider-order", "canonical", "src/issue-vm", {
    sample: "/api/settings/issue-vm/provider-order",
    member: 200,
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
  api("POST DELETE", "/api/settings/webhooks/setup", "canonical", "src/workspace-webhooks", {
    via: "/api/settings/webhooks",
  }),
  api("POST", "/api/webhook-setup/v1/redeem", "canonical", "src/workspace-webhooks"),
  api("DELETE", "/api/settings/webhooks/:id", "canonical", "src/workspace-webhooks", {
    via: "/api/settings/webhooks",
  }),
  api("POST", "/api/settings/webhooks/:id/:action", "canonical", "src/workspace-webhooks", {
    via: "/api/settings/webhooks",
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
  api("GET PUT", "/api/settings/cost-budget", "canonical", "src/costs", {
    sample: "/api/settings/cost-budget",
    member: 403,
  }),
  api("GET PUT", "/api/settings/alert-destinations", "canonical", "src/alert-destinations", {
    sample: "/api/settings/alert-destinations",
    member: 403,
  }),
  api("POST", "/api/settings/alert-destinations/test", "canonical", "src/alert-destinations", {
    sample: "/api/settings/alert-destinations/test",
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
  api("POST", "/api/settings/probes/collect", "canonical", "src/probe-collector", {
    sample: "/api/settings/probes/collect",
  }),
  api("GET", "/api/settings/issue-sources/identities", "canonical", "src/issue-sources", {
    sample: "/api/settings/issue-sources/identities",
    member: 200,
  }),
  api("POST", "/api/settings/issue-sources/:source/link", "canonical", "src/issue-sources", {
    via: "/api/settings/issue-sources",
  }),
  api("POST", "/api/settings/issue-sources/:source/unlink", "canonical", "src/issue-sources", {
    via: "/api/settings/issue-sources",
  }),
  api("GET", "/api/settings/issue-sources", "canonical", "src/issue-sources", {
    sample: "/api/settings/issue-sources",
    member: 403,
  }),
  api("PUT", "/api/settings/issue-sources/:source/settings", "canonical", "src/issue-sources", {
    via: "/api/settings/issue-sources",
  }),
  api("POST", "/api/settings/issue-sources/:source/connect", "canonical", "src/issue-sources", {
    via: "/api/settings/issue-sources",
  }),
  api("POST", "/api/settings/issue-sources/:source/disconnect", "canonical", "src/issue-sources", {
    via: "/api/settings/issue-sources",
  }),
  api("GET", "/api/settings/issue-sources/:source/callback", "canonical", "src/issue-sources", {
    via: "/api/settings/issue-sources",
  }),
];
