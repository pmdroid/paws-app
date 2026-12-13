import { api, type RouteEntry } from "./entry";

export const WORKSPACES_ROUTES: RouteEntry[] = [
  ...[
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
  api("GET DELETE", "/api/workspaces/slack", "delegated", "src/slack"),
  api("POST", "/api/workspaces/slack/connect", "delegated", "src/slack"),
  api("POST", "/api/workspaces/slack/adopt", "delegated", "src/slack"),
  api("GET DELETE", "/api/workspaces/slack/link", "delegated", "src/slack"),
  api("GET DELETE", "/api/workspaces/slack/links", "delegated", "src/slack"),
  api("GET PUT", "/api/workspaces/slack/disclosure", "delegated", "src/slack"),
  api("GET PUT DELETE", "/api/workspaces/slack/channel", "delegated", "src/slack"),
  api("GET", "/api/workspaces/sentry", "delegated", "src/sentry"),
  api("POST", "/api/workspaces/sentry/install", "delegated", "src/sentry"),
  api("POST", "/api/workspaces/sentry/service-account", "delegated", "src/sentry"),
  api("PUT", "/api/workspaces/sentry/:id/projects", "delegated", "src/sentry", {
    sample: "/api/workspaces/sentry/01M9PMDF0GH5QVAHTMZNWFT83S/projects",
  }),
];
