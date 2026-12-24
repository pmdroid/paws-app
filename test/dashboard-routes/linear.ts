import { api, type RouteEntry } from "./entry";

export const LINEAR_ROUTES: RouteEntry[] = [
  api("GET", "/api/integrations/hoot/v1/connection", "preserved", "src/server", {
    anonymous: 404,
    publicReason: "disabled without a machine credential configuration",
    member: 404,
  }),
  api("POST", "/api/integrations/hoot/v1/issues", "preserved", "src/server", {
    anonymous: 404,
    publicReason: "disabled without a machine credential configuration",
    member: 404,
  }),
  api("GET", "/api/integrations/hoot/v1/issues/:id", "preserved", "src/server", {
    via: "/api/integrations/hoot/v1/issues",
    sample: "/api/integrations/hoot/v1/issues/DEMO-1",
    anonymous: 404,
    publicReason: "disabled without a machine credential configuration",
    member: 404,
  }),
  api("POST", "/api/integrations/hoot/v1/work", "canonical", "src/server", {
    anonymous: 404,
    publicReason: "disabled without a machine credential configuration",
    member: 404,
  }),
  api("GET", "/api/integrations/hoot/v1/work/:id", "canonical", "src/server", {
    via: "/api/integrations/hoot/v1/work",
    sample: "/api/integrations/hoot/v1/work/01JZ0000000000000000000000",
    anonymous: 404,
    publicReason: "disabled without a machine credential configuration",
    member: 404,
  }),
  ...["start", "exchange", "revoke"].map((route) =>
    api("POST", `/api/integrations/hoot/v1/links/${route}`, "preserved", "src/server", {
      anonymous: 404,
      publicReason: "disabled without a machine credential configuration",
    }),
  ),
  api("GET", "/api/integrations/hoot/v1/links/current", "preserved", "src/server", {
    anonymous: 404,
    publicReason: "disabled without a machine credential configuration",
    member: 404,
  }),
  api("GET", "/api/integrations/hoot/v1/links/linear/callback", "preserved", "src/server", {
    anonymous: 404,
    publicReason: "disabled without a machine credential configuration",
  }),
  api("GET POST", "/api/integrations/hoot/v1/links/authorize/:id", "preserved", "src/server", {
    via: "/api/integrations/hoot/v1/links/authorize",
    sample: "/api/integrations/hoot/v1/links/authorize/pending",
    anonymous: 404,
    publicReason: "disabled without a machine credential configuration",
  }),
  api("GET", "/api/linear/artifacts/*", "preserved", "src/dashboard"),
  api("GET POST", "/api/linear/sessions", "preserved", "src/dashboard", {
    sample: "/api/linear/sessions",
  }),
];
