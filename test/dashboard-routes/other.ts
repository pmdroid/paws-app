import { api, type RouteEntry } from "./entry";

export const OTHER_ROUTES: RouteEntry[] = [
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
  api("*", "/api/*", "preserved", "src/server", { sample: "/api/unknown" }),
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
  api("GET", "/auth/github", "delegated", "src/workspace", {
    anonymous: 404,
    publicReason: "starts GitHub sign-in when Paws runs without Linear",
  }),
  api("GET", "/auth/github/callback", "delegated", "src/workspace", {
    anonymous: 404,
    publicReason: "GitHub sign-in callback, checked by its state",
  }),
  api("GET", "/auth/linear/install/callback", "delegated", "src/onboarding", {
    anonymous: 404,
    publicReason: "Linear install OAuth callback, checked by its state",
  }),
  api("GET", "/auth/github-app/callback", "delegated", "src/server", {
    unprobed: "GitHub setup throws on the fixture's http origin",
  }),
  api("GET", "/auth/github-attribution/callback", "delegated", "src/workspace"),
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
    ["/webhooks/github", "packages/plugin-github", 404],
    ["/webhooks/issues/*", "src/issue-intake", 404],
  ].map(([pattern, owner, anonymous]) =>
    api("POST", pattern as string, "preserved", owner as string, {
      anonymous: anonymous as number,
      publicReason: "webhook, checked by its signature",
    }),
  ),
];
