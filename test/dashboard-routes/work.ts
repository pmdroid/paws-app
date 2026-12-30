import { api, type RouteEntry } from "./entry";

export const WORK_ROUTES: RouteEntry[] = [
  api("GET POST", "/api/issue-starts", "canonical", "PAS-4880", { sample: "/api/issue-starts" }),
  api("GET", "/api/work", "canonical", "PAS-4222", { sample: "/api/work" }),
  api("POST", "/api/work", "canonical", "PAS-4222", { sample: "/api/work" }),
  api("PUT", "/api/work/archive", "canonical", "PAS-4456", { sample: "/api/work/archive" }),
  api("GET PUT", "/api/work/project-routes", "canonical", "PAS-5014", {
    sample: "/api/work/project-routes",
    member: 403,
  }),
  api("GET POST", "/api/work/proposals", "canonical", "PAS-4450", {
    sample: "/api/work/proposals",
  }),
  api("GET POST", "/api/work/schedules", "canonical", "PAS-4460", {
    sample: "/api/work/schedules",
  }),
  api("PATCH", "/api/work/schedules/:id", "canonical", "PAS-4460", {
    via: "/api/work/schedules",
    sample: "/api/work/schedules/01JWXRKF11E000000000000000",
  }),
  api("GET POST", "/api/work/templates", "canonical", "PAS-4459", {
    sample: "/api/work/templates",
  }),
  api("PUT DELETE", "/api/work/templates/:id", "canonical", "PAS-4459"),
  api("GET POST", "/api/work/files", "canonical", "PAS-4227", { sample: "/api/work/files" }),
  api("GET POST", "/api/work/local-change", "canonical", "PAS-4654", {
    sample: "/api/work/local-change",
  }),
  api("GET HEAD DELETE", "/api/work/files/:id", "canonical", "PAS-4227", {
    via: "/api/work/files",
    sample: "/api/work/files/01JWXRKF11E000000000000000",
  }),
  api("GET", "/api/local-repositories", "canonical", "PAS-5011", {
    sample: "/api/local-repositories",
    member: 403,
  }),
  api("POST", "/api/local-repositories", "canonical", "PAS-4652", {
    sample: "/api/local-repositories",
  }),
  api("POST PUT", "/api/local-repositories/inspect", "canonical", "PAS-5012", {
    via: "/api/local-repositories",
    sample: "/api/local-repositories/inspect",
  }),
  api("POST", "/api/local-repositories/browse", "canonical", "PAS-4652", {
    via: "/api/local-repositories",
    sample: "/api/local-repositories/browse",
  }),
  api("DELETE", "/api/local-repositories/:id", "canonical", "PAS-4652", {
    via: "/api/local-repositories",
    sample: "/api/local-repositories/local%3A01JWXRKF11E000000000000000",
  }),
  api("PUT", "/api/work/relations", "canonical", "PAS-4455", {
    sample: "/api/work/relations",
  }),
];
