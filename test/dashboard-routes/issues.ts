import { api, type RouteEntry } from "./entry";

export const ISSUES_ROUTES: RouteEntry[] = [
  api("POST", "/api/issues/session-search", "preserved", "src/session-search", {
    sample: "/api/issues/session-search",
  }),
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
];
