import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

export type Surface = "spa" | "settings" | "html" | "legacy" | "http";

export type Disposition = "canonical" | "alias" | "preserved" | "delegated" | "removed";

export interface RouteEntry {
  surface: Surface;
  method: string;
  pattern: string;
  disposition: Disposition;
  owner: string;
  view?: string;
  via?: string | null;
  sample?: string;
  anonymous?: number;
  publicReason?: string;
  unprobed?: string;
  member?: number;
}

const spa = (
  pattern: string,
  view: string,
  disposition: Disposition,
  owner: string,
): RouteEntry => ({ surface: "spa", method: "GET", pattern, view, disposition, owner });

const api = (
  method: string,
  pattern: string,
  disposition: Disposition,
  owner: string,
  extra: Partial<RouteEntry> = {},
): RouteEntry => ({ surface: "http", method, pattern, disposition, owner, ...extra });

const USER_SETTINGS_PAGE_IDS = ["account", "agent-accounts"];

const WORKSPACE_PAGE_IDS = [
  "agents",
  "merging",
  "repositories",
  "closeout",
  "storage",
  "limits",
  "alerts",
  "telemetry",
  "splits",
  "issue-vms",
  "runner-vms",
  "brief",
  "integrations",
  "mcp-servers",
  "performance",
  "members",
  "audit",
  "experimental",
];

const settingsPage = (
  area: "settings" | "workspace",
  id: string,
  disposition: Disposition,
  owner: string,
): RouteEntry => ({
  surface: "settings",
  method: "GET",
  pattern: `/${area}/${id}`,
  view: area,
  disposition,
  owner,
});

export const DASHBOARD_ROUTES: RouteEntry[] = [
  spa("/", "overview", "canonical", "PAS-903"),
  spa("/overview", "overview", "alias", "PAS-895"),
  spa("/queue", "overview", "alias", "PAS-895"),
  spa("/issues", "issues", "canonical", "PAS-901"),
  spa("/issues/:id", "issues", "canonical", "PAS-901"),
  spa("/epics", "issues", "alias", "PAS-895"),
  spa("/epics/:id", "issues", "alias", "PAS-895"),
  spa("/runs", "issues", "alias", "PAS-902"),
  spa("/runs/:id", "alias", "alias", "PAS-902"),
  spa("/sessions", "issues", "alias", "PAS-902"),
  spa("/sessions/:id", "alias", "alias", "PAS-902"),
  spa("/verdicts", "issues", "alias", "PAS-902"),
  spa("/verdicts/:id", "alias", "alias", "PAS-902"),
  spa("/questions", "questions", "canonical", "PAS-904"),
  spa("/questions/:id", "questions", "canonical", "PAS-904"),
  spa("/notebooks", "notebooks", "canonical", "PAS-2293"),
  spa("/workspace/notebook", "workspace", "alias", "PAS-2293"),
  spa("/settings/notebook", "settings", "alias", "PAS-2293"),
  spa("/workspace/workspace", "workspace", "alias", "PAS-2399"),
  spa("/settings/workspace", "settings", "alias", "PAS-2399"),
  spa("/workspace/member-vm", "workspace", "alias", "PAS-2473"),
  spa("/settings/member-vm", "settings", "alias", "PAS-2473"),
  spa("/costs", "costs", "canonical", "PAS-3098"),
  spa("/merge-queue", "mergeQueue", "canonical", "PAS-905"),
  spa("/evidence", "evidence", "canonical", "PAS-906"),
  spa("/evidence/:id", "evidence", "canonical", "PAS-906"),
  spa("/runners", "runners", "preserved", "src/runner-control"),
  spa("/runners/:id", "runners", "preserved", "src/runner-control"),
  spa("/findings", "findings", "preserved", "src/dashboard"),
  spa("/improvements", "improvements", "canonical", "PAS-918"),
  spa("/improvements/:id", "improvements", "canonical", "PAS-918"),
  spa("/improvements/reports/:id", "improvements", "canonical", "PAS-918"),
  spa("/improvements/history", "improvements", "canonical", "PAS-918"),
  spa("/improvements/settings", "improvements", "canonical", "PAS-918"),
  spa("/retros", "improvements", "alias", "PAS-918"),
  spa("/retros/:id", "improvements", "alias", "PAS-918"),
  spa("/settings", "settings", "preserved", "src/settings"),
  ...USER_SETTINGS_PAGE_IDS.map((id) => settingsPage("settings", id, "preserved", "src/settings")),
  spa("/workspace", "workspace", "canonical", "PAS-2086"),
  settingsPage("workspace", "overview", "canonical", "PAS-3706"),
  ...WORKSPACE_PAGE_IDS.map((id) => settingsPage("workspace", id, "canonical", "PAS-2086")),
  settingsPage("settings", "overview", "alias", "PAS-3706"),
  ...WORKSPACE_PAGE_IDS.map((id) => settingsPage("settings", id, "alias", "PAS-2086")),
  {
    surface: "html",
    method: "GET",
    pattern: "index.html",
    disposition: "canonical",
    owner: "PAS-895",
  },
  {
    surface: "html",
    method: "GET",
    pattern: "transcript.html",
    disposition: "canonical",
    owner: "PAS-895",
  },
  {
    surface: "legacy",
    method: "GET",
    pattern: "#/:path",
    disposition: "alias",
    owner: "PAS-895",
  },

  api("GET", "/dashboard", "canonical", "PAS-895", {
    sample: "/dashboard/",
    member: 200,
    anonymous: 200,
    publicReason: "static dashboard shell; its data routes require a session",
  }),
  api("GET", "/dashboard/:page", "canonical", "PAS-895", {
    via: "/dashboard",
    sample: "/dashboard/issues/PAS-1",
    member: 200,
    anonymous: 200,
    publicReason: "static dashboard shell; its data routes require a session",
  }),
  api("GET", "/dashboard/runs/:id/transcript", "canonical", "PAS-895", {
    via: "/dashboard",
    sample: "/dashboard/runs/{run}/transcript",
    member: 200,
    anonymous: 200,
    publicReason: "static dashboard shell; its data routes require a session",
  }),
  api("GET", "/dashboard/assets/:file", "canonical", "PAS-895", {
    via: "/dashboard",
    anonymous: 404,
    publicReason: "static dashboard assets",
  }),
  api("GET", "/", "alias", "PAS-895", {
    via: null,
    sample: "/?from=linear",
    anonymous: 307,
    publicReason: "redirects to the dashboard shell",
  }),
  api("GET", "/status", "removed", "PAS-895", {
    via: null,
    sample: "/status",
    anonymous: 404,
    publicReason: "removed route answers 404",
  }),
  api("GET", "/status/:page", "removed", "PAS-895", {
    via: null,
    sample: "/status/issues/PAS-1?from=linear",
    anonymous: 404,
    publicReason: "removed route answers 404",
  }),
  api("POST", "/status/:page", "removed", "PAS-895", {
    via: null,
    sample: "/status/issues/PAS-1",
    anonymous: 404,
    publicReason: "removed route answers 404",
  }),
  api("GET", "/evidence/:id", "alias", "PAS-906", {
    sample: "/evidence/01JEV1DENCE0000000000000AB",
    anonymous: 307,
    publicReason: "redirects to the dashboard evidence page",
  }),

  api("GET", "/api/setup", "canonical", "PAS-3416", { sample: "/api/setup", member: 200 }),
  api("GET", "/api/overview", "canonical", "PAS-2030", { sample: "/api/overview", member: 200 }),
  api("GET", "/api/issues", "canonical", "PAS-859", { sample: "/api/issues", member: 200 }),
  api("GET", "/api/issues/:id", "canonical", "PAS-859", {
    via: "/api/issues",
    sample: "/api/issues/PAS-1",
    member: 200,
  }),
  api("GET", "/api/issues/:id/attempts/:attempt/checks/:check/log", "canonical", "PAS-859", {
    via: "/api/issues",
    sample: "/api/issues/PAS-1/attempts/1/checks/test/log",
    member: 404,
  }),
  api("GET", "/api/questions", "canonical", "PAS-904", { sample: "/api/questions", member: 200 }),
  api("GET", "/api/questions/:id", "canonical", "PAS-904", {
    via: "/api/questions",
    sample: "/api/questions/q-PAS-1",
    member: 200,
  }),
  api("GET", "/api/merge-queue", "canonical", "PAS-905", {
    sample: "/api/merge-queue",
    member: 200,
  }),
  api("GET", "/api/evidence", "canonical", "PAS-906", { sample: "/api/evidence", member: 200 }),
  api("GET", "/api/evidence/:id/metadata", "canonical", "PAS-906", {
    via: "/api/evidence",
    sample: "/api/evidence/{evidence}/metadata",
    member: 200,
  }),
  api("GET", "/api/evidence/:id", "preserved", "src/evidence", {
    sample: "/api/evidence/{evidence}",
    member: 200,
  }),
  api("GET HEAD", "/api/evidence/*", "preserved", "src/evidence"),
  api("GET", "/api/notebooks", "canonical", "PAS-2278", {
    sample: "/api/notebooks",
    member: 200,
  }),
  api("*", "/api/notebooks/*", "canonical", "PAS-2278"),
  api("GET", "/api/notebooks/:kind/:id", "canonical", "PAS-2278", {
    via: "/api/notebooks/*",
    sample: "/api/notebooks/repository/other%2Fsecret",
    member: 404,
  }),
  api("POST", "/api/notebooks/:kind/:id/edits", "canonical", "PAS-2278", {
    via: "/api/notebooks/*",
    sample: "/api/notebooks/repository/other%2Fsecret/edits",
    member: 403,
  }),
  api("POST", "/api/notebooks/:kind/:id/undo", "canonical", "PAS-2278", {
    via: "/api/notebooks/*",
    sample: "/api/notebooks/repository/other%2Fsecret/undo",
    member: 403,
  }),
  api("GET", "/api/aliases/:kind/:id", "canonical", "PAS-902", {
    via: "/api/aliases",
    sample: "/api/aliases/runs/{run}",
    member: 200,
  }),
  api("GET", "/api/status", "removed", "PAS-907", {
    via: null,
    sample: "/api/status",
    member: 404,
  }),
  api("GET", "/api/status/items/:id", "removed", "PAS-907", {
    via: null,
    sample: "/api/status/items/PAS-1",
    member: 404,
  }),
  api("GET", "/api/closeout-artifact", "preserved", "src/dashboard", {
    sample: "/api/closeout-artifact",
  }),
  api("GET", "/api/runs/transcript", "preserved", "src/dashboard", {
    sample: "/api/runs/transcript?run={run}",
  }),
  api("GET", "/api/linear/artifacts/*", "preserved", "src/dashboard"),
  api("GET POST", "/api/linear/sessions", "preserved", "src/dashboard", {
    sample: "/api/linear/sessions",
  }),
  api("POST", "/api/link-asks", "preserved", "src/questions", { sample: "/api/link-asks" }),
  api("POST", "/api/questions/answer", "preserved", "src/questions", {
    sample: "/api/questions/answer",
  }),
  api("GET POST", "/api/execution-controls", "preserved", "src/execution-controls", {
    sample: "/api/execution-controls",
  }),
  api("POST", "/api/blocker-checks", "preserved", "src/intake", {
    sample: "/api/blocker-checks",
  }),
  api("GET", "/api/fix-records", "removed", "PAS-2963", {
    via: null,
    sample: "/api/fix-records?reason=ci",
    member: 404,
  }),
  api("GET POST", "/api/findings", "preserved", "src/dashboard", { sample: "/api/findings" }),
  api("GET POST", "/api/finding-groups", "preserved", "src/dashboard", {
    sample: "/api/finding-groups",
  }),
  api("POST", "/api/review-findings/issues", "preserved", "src/finding-issues", {
    sample: "/api/review-findings/issues",
  }),
  api("POST", "/api/visual-review-changes", "preserved", "src/evidence", {
    sample: "/api/visual-review-changes",
  }),
  api("*", "/api/*", "preserved", "src/server", { sample: "/api/unknown" }),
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
  api("GET", "/api/settings/connections", "canonical", "src/settings", {
    sample: "/api/settings/connections",
  }),
  api("GET DELETE", "/api/settings/connections/:id", "canonical", "src/settings", {
    sample: "/api/settings/connections/01M9PMDF0GH5QVAHTMZNWFT83S",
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
  api("GET", "/api/metrics", "preserved", "src/settings", {
    sample: "/api/metrics?names=http.request&step=hour",
  }),
  api("GET", "/api/costs", "canonical", "src/costs", { sample: "/api/costs" }),
  api("GET", "/api/alerts", "canonical", "src/alerts", { sample: "/api/alerts", member: 403 }),
  api("GET", "/api/metrics/stages", "preserved", "src/settings", {
    sample: "/api/metrics/stages?repository=acme/app",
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
  api("GET", "/api/settings/storage-cleanup", "preserved", "src/settings", {
    sample: "/api/settings/storage-cleanup",
  }),
  api("PUT", "/api/settings/storage-cleanup", "preserved", "src/settings", {
    sample: "/api/settings/storage-cleanup",
  }),
  api("GET", "/api/settings/storage-cleanup/preview", "preserved", "src/settings", {
    sample: "/api/settings/storage-cleanup/preview",
  }),
  api("POST", "/api/settings/storage-cleanup/preview", "preserved", "src/settings", {
    sample: "/api/settings/storage-cleanup/preview",
  }),
  api("POST", "/api/settings/storage-cleanup/run", "preserved", "src/settings", {
    sample: "/api/settings/storage-cleanup/run",
  }),
  api("GET", "/api/settings/storage-cleanup/history", "preserved", "src/settings", {
    sample: "/api/settings/storage-cleanup/history",
  }),
  api("POST", "/api/settings/probes/collect", "canonical", "src/probe-collector", {
    sample: "/api/settings/probes/collect",
  }),
  api("*", "/api/retros/*", "delegated", "src/retros"),
  api("GET PUT", "/api/retros/settings", "delegated", "src/retros", {
    sample: "/api/retros/settings",
  }),
  api("GET PUT", "/api/retros/schedule", "delegated", "src/retros", {
    sample: "/api/retros/schedule",
  }),
  api("POST", "/api/retros/runs", "delegated", "src/retros", { sample: "/api/retros/runs" }),
  api("POST", "/api/retros/preview", "delegated", "src/retros", {
    sample: "/api/retros/preview",
  }),
  api("GET", "/api/retros/history", "delegated", "src/retros", { sample: "/api/retros/history" }),
  api("GET", "/api/retros/reports/:id", "delegated", "src/retros", {
    sample: "/api/retros/reports/{run}",
  }),
  ...["digest", "report", "prompt", "settings", "items/:item/evidence"].map((file) =>
    api("GET", `/api/retros/reports/:id/${file}`, "delegated", "src/retros", {
      via: "/api/retros/reports/:id",
    }),
  ),
  api("GET", "/api/improvements", "delegated", "src/improvements", {
    sample: "/api/improvements",
  }),
  api("*", "/api/improvements/*", "delegated", "src/improvements", {
    via: "/api/improvements/",
  }),
  api("GET", "/api/improvements/:id", "delegated", "src/improvements", {
    sample: "/api/improvements/{run}",
  }),
  api("POST", "/api/improvements/:id/decision", "delegated", "src/improvements", {
    sample: "/api/improvements/{run}/decision",
  }),
  api("GET", "/api/improvements/attention", "delegated", "src/improvements", {
    sample: "/api/improvements/attention",
  }),
  api("GET", "/api/improvements/:id/follow-through", "delegated", "src/improvements", {
    sample: "/api/improvements/{run}/follow-through",
  }),
  ...["delegate", "verification", "criterion", "recovery"].map((action) =>
    api("POST", `/api/improvements/:id/${action}`, "delegated", "src/improvements"),
  ),
  api("POST", "/api/improvements/:id/deliveries/:delivery/retry", "delegated", "src/improvements"),
  api("POST", "/api/improvements/:id/deliveries/:delivery/cancel", "delegated", "src/improvements"),
  api(
    "POST",
    "/api/improvements/:id/deliveries/:delivery/destination",
    "delegated",
    "src/improvements",
  ),
  api("GET", "/api/runners", "delegated", "src/runner-control", { sample: "/api/runners" }),
  ...["GET", "PUT", "DELETE"].map((method) =>
    api(method, "/api/runners/:id/vm-host", "canonical", "src/vm-hosts", {
      sample: "/api/runners/01JRRNNER0000000000000000A/vm-host",
      member: 403,
    }),
  ),
  api("GET", "/api/vm-hosts", "canonical", "src/vm-hosts", {
    sample: "/api/vm-hosts",
    member: 200,
  }),
  ...[
    ["POST", "/api/runners/enrollments"],
    ["GET", "/api/runners/usage"],
    ["GET", "/api/runners/models"],
    ["POST", "/api/runners/coding-agents/update-all"],
    ["POST", "/api/runners/:id/coding-agents/:agent/update"],
    ["POST", "/api/runners/:id/status"],
    ["GET", "/api/runners/:id/health"],
    ["PUT", "/api/runners/:id/concurrency"],
    ["PUT", "/api/runners/:id/repositories"],
    ["GET PUT", "/api/runners/:id/policy"],
    ["POST", "/api/runners/:id/fix-slots"],
    ["PUT", "/api/runners/:id/priority"],
    ["POST", "/api/runners/:id/sessions/move"],
    ["POST", "/api/runners/:id/sessions/:session/move"],
    ["GET POST", "/api/runners/vm"],
    ["POST", "/api/runners/vm/delete"],
    ["POST", "/api/runners/vm/retry"],
    ["POST", "/api/runners/vm/pool"],
    ["GET", "/api/runners/vm/pools"],
  ].map(([method, pattern]) =>
    api(method!, pattern!, "delegated", "src/runner-control", {
      sample: pattern!.replaceAll(":id", "01JRUNNER0000000000000000A"),
    }),
  ),
  api("GET", "/api/runners/issue-vms", "delegated", "src/issue-vm"),
  api("GET POST", "/api/runners/agent-accounts", "delegated", "src/account-management"),
  ...[
    ["PUT", "/api/runners/agent-accounts/order"],
    ["PUT", "/api/runners/agent-accounts/:id/extra-usage"],
    ["PUT", "/api/runners/agent-accounts/:id/enabled"],
    ["PATCH DELETE", "/api/runners/agent-accounts/:id"],
    ["POST", "/api/runners/agent-accounts/:id/sign-in"],
    ["GET POST", "/api/runners/agent-accounts/:id/device"],
    ["DELETE", "/api/runners/agent-accounts/:id/credential"],
    ["PUT", "/api/runners/agent-accounts/:id/token"],
    ["PUT", "/api/runners/agent-accounts/:id/api-key"],
    ["POST PUT", "/api/runners/agent-accounts/:id/google-sign-in"],
    ["POST", "/api/runners/agent-accounts/:id/google-terms"],
  ].map(([method, pattern]) =>
    api(method!, pattern!, "delegated", "src/account-management", {
      via: "/api/runners/agent-accounts",
    }),
  ),
  api("POST", "/api/runner-enrollments", "delegated", "src/runner-control"),
  ...[
    "GET /api/auth/session",
    "POST /api/auth/logout",
    "GET /api/workspaces",
    "POST /api/workspaces/select",
    "GET POST /api/workspaces/members",
    "GET PUT /api/workspaces/repositories",
    "GET /api/workspaces/audit",
    "GET POST /api/workspaces/decisions",
    "GET POST /api/workspaces/github-attribution",
    "GET POST /api/workspaces/github-integration",
  ].map((route) => {
    const pattern = route.slice(route.lastIndexOf(" ") + 1);
    return api(route.slice(0, route.lastIndexOf(" ")), pattern, "delegated", "src/workspace", {
      sample: pattern,
    });
  }),
  ...["github-connect", "github-app", "github-setup"].map((page) =>
    api("GET POST", `/api/workspaces/${page}`, "delegated", "src/workspace", {
      unprobed: "GitHub setup throws on the fixture's http origin",
    }),
  ),
  api("POST", "/api/workspaces/github-app/webhook-secret", "delegated", "src/server", {
    unprobed: "GitHub setup throws on the fixture's http origin",
  }),
  api("GET POST", "/setup", "delegated", "src/onboarding", {
    anonymous: 404,
    publicReason: "first-run setup before any session exists",
  }),
  api("GET", "/auth/linear", "delegated", "src/workspace", {
    anonymous: 303,
    publicReason: "starts Linear sign-in",
  }),
  api("GET", "/auth/linear/callback", "delegated", "src/workspace", {
    anonymous: 400,
    publicReason: "Linear OAuth callback, checked by its state",
  }),
  api("GET", "/auth/linear/install/callback", "delegated", "src/onboarding", {
    anonymous: 404,
    publicReason: "Linear install OAuth callback, checked by its state",
  }),
  api("GET", "/auth/github-app/callback", "delegated", "src/server", {
    unprobed: "GitHub setup throws on the fixture's http origin",
  }),
  api("GET", "/auth/github-attribution/callback", "delegated", "src/workspace"),
  api("GET", "/oauth/slack/callback", "delegated", "src/slack", {
    anonymous: 303,
    publicReason: "Slack OAuth callback, checked by its state",
  }),
  api("GET POST", "/oauth/slack/link", "delegated", "src/slack", {
    sample: "/oauth/slack/link?team=T01&channel=C01&user=U01",
  }),
  api("GET DELETE", "/api/workspaces/slack", "delegated", "src/slack"),
  api("POST", "/api/workspaces/slack/connect", "delegated", "src/slack"),
  api("POST", "/api/workspaces/slack/adopt", "delegated", "src/slack"),
  api("GET DELETE", "/api/workspaces/slack/link", "delegated", "src/slack"),
  api("GET DELETE", "/api/workspaces/slack/links", "delegated", "src/slack"),
  api("GET PUT", "/api/workspaces/slack/disclosure", "delegated", "src/slack"),
  api("GET PUT DELETE", "/api/workspaces/slack/channel", "delegated", "src/slack"),
  api("GET PUT", "/api/settings/slack-app", "delegated", "src/slack"),
  api("GET", "/oauth/sentry/callback", "delegated", "src/sentry", {
    anonymous: 302,
    publicReason: "Sentry install callback, checked by its session-bound state",
  }),
  api("GET", "/api/workspaces/sentry", "delegated", "src/sentry"),
  api("POST", "/api/workspaces/sentry/install", "delegated", "src/sentry"),
  api("POST", "/api/workspaces/sentry/service-account", "delegated", "src/sentry"),
  api("PUT", "/api/workspaces/sentry/:id/projects", "delegated", "src/sentry", {
    sample: "/api/workspaces/sentry/01M9PMDF0GH5QVAHTMZNWFT83S/projects",
  }),
  api("GET POST", "/onboard/:id", "delegated", "src/onboarding", {
    anonymous: 404,
    publicReason: "onboarding link, checked by its token",
  }),
  api("GET POST", "/onboard/:id/github", "delegated", "src/onboarding", {
    via: "/onboard/:id",
    anonymous: 405,
    publicReason: "onboarding link, checked by its token",
  }),
  api("GET", "/onboard/*", "delegated", "src/onboarding", {
    anonymous: 404,
    publicReason: "onboarding link, checked by its token",
  }),
  api("GET", "/health", "preserved", "src/server", {
    sample: "/health",
    anonymous: 200,
    publicReason: "health check",
  }),
  ...[
    ["/webhooks", "src/server", 404],
    ["/webhooks/*", "src/server", 404],
    ["/webhooks/linear", "src/linear", 404],
    ["/webhooks/github", "src/github", 404],
    ["/webhooks/slack", "src/slack", 401],
    ["/webhooks/sentry", "src/sentry", 401],
  ].map(([pattern, owner, anonymous]) =>
    api("POST", pattern as string, "preserved", owner as string, {
      anonymous: anonymous as number,
      publicReason: "webhook, checked by its signature",
    }),
  ),
];

const ROUTE_ROOTS = "api|webhooks|auth|onboard|setup|oauth|health|dashboard|status|evidence";
const QUOTED = new RegExp(`(["'\`])\\^?(/(?:${ROUTE_ROOTS})(?:[/?#<$][^"'\`\\n]*?)?)\\1`, "g");
const REGEX = new RegExp(`/\\^(\\\\/(?:${ROUTE_ROOTS})(?:[^/\\n\\\\]|\\\\.)*)/[gimsuy]*`, "g");

export interface SourceRoute {
  path: string;
  file: string;
}

function productionFiles(root: string): string[] {
  const files: string[] = [];
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (
          !["testing", "test", "migrations"].includes(entry.name) &&
          path !== join(root, "src/db/schema") &&
          path !== join(root, "src/db/schema-pg")
        )
          walk(path);
      } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$|^migrations?\b/.test(entry.name))
        files.push(path);
    }
  };
  walk(join(root, "src"));
  return files;
}

function code(source: string): string {
  return source
    .split("\n")
    .filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line))
    .join("\n");
}

export function normalizeRoute(literal: string): string {
  let path = literal
    .replace(/\\\//g, "/")
    .replace(/\(\?:[^)]*\)\?/g, "")
    .replace(/\/\?\$?$/, "")
    .replace(/\$$/, "");
  let out = "";
  for (let index = 0; index < path.length; index++) {
    const start = path.startsWith("${", index) ? index + 1 : path[index] === "(" ? index : -1;
    if (start < 0) {
      out += path[index];
      continue;
    }
    let depth = 0;
    let end = start;
    for (; end < path.length; end++) {
      if (path[end] === "{" || path[end] === "(") depth++;
      if (path[end] === "}" || path[end] === ")") depth--;
      if (depth === 0) break;
    }
    if (!out.endsWith("/")) break;
    out += ":param";
    index = end;
  }
  return out
    .replace(/\[[^\]]*\](\{\d+(,\d*)?\}|\+|\*)?/g, ":param")
    .replace(/<[^>]+>/g, ":param")
    .split(/[?#]/)[0]!;
}

export function sourceRoutes(root: string): SourceRoute[] {
  const found = new Map<string, SourceRoute>();
  for (const file of productionFiles(root)) {
    const text = code(readFileSync(file, "utf8"));
    for (const pattern of [QUOTED, REGEX]) {
      for (const match of text.matchAll(pattern)) {
        const path = normalizeRoute(match[pattern === QUOTED ? 2 : 1]!);
        const key = `${path} ${relative(root, file)}`;
        if (!found.has(key)) found.set(key, { path, file: relative(root, file) });
      }
    }
  }
  return [...found.values()];
}

export function routeMatches(pattern: string, path: string): boolean {
  if (pattern.endsWith("/*")) return path === pattern.slice(0, -1);
  if (path.endsWith("/*")) return pattern === path;
  const shape = new RegExp(
    `^${pattern
      .split("/")
      .map((part) => (part.startsWith(":") ? "[^/]+" : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
      .join("/")}$`,
  );
  return shape.test(path);
}

export function routeHeads(root: string): string[] {
  const source = readFileSync(join(root, "src/dashboard/src/client/route.ts"), "utf8");
  const body = source.slice(source.indexOf("export function matchRoute"));
  const heads = [
    ...body.slice(0, body.indexOf("\n}\n")).matchAll(/case (?:"([^"]+)"|undefined):/g),
  ];
  return heads.map((match) => match[1] ?? "");
}

export function htmlEntrypoints(root: string): string[] {
  return readdirSync(join(root, "src/dashboard/src/client"))
    .filter((name) => name.endsWith(".html"))
    .sort();
}
