import { api, type RouteEntry } from "./entry";

export const WORKSPACES_ROUTES: RouteEntry[] = [
  ...[
    "GET /api/workspaces",
    "POST /api/workspaces/select",
    "GET PUT /api/workspaces/members",
    "GET PUT /api/workspaces/repositories",
    "GET POST PUT /api/workspaces/invites",
    "GET /api/workspaces/audit",
    "GET POST /api/workspaces/decisions",
    "GET POST /api/workspaces/github-integration",
  ].map((route) => {
    const pattern = route.slice(route.lastIndexOf(" ") + 1);
    return api(route.slice(0, route.lastIndexOf(" ")), pattern, "delegated", "src/workspace", {
      sample: pattern,
    });
  }),
  ...["github-connect", "github-app", "repository-setup"].map((page) =>
    api(
      page === "repository-setup" ? "GET POST PUT PATCH" : "GET POST",
      `/api/workspaces/${page}`,
      "delegated",
      "src/workspace",
      {
        unprobed: "GitHub setup throws on the fixture's http origin",
      },
    ),
  ),
  api("POST", "/api/workspaces/github-app/webhook-secret", "delegated", "src/server", {
    unprobed: "GitHub setup throws on the fixture's http origin",
  }),
];
