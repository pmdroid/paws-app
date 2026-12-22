import { api, type RouteEntry } from "./entry";

export const WORK_ROUTES: RouteEntry[] = [
  api("GET", "/api/work", "canonical", "PAS-4222", { sample: "/api/work" }),
  api("POST", "/api/work", "canonical", "PAS-4222", { sample: "/api/work" }),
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
  api("GET POST", "/api/work/files", "canonical", "PAS-4227", { sample: "/api/work/files" }),
  api("GET HEAD DELETE", "/api/work/files/:id", "canonical", "PAS-4227", {
    via: "/api/work/files",
    sample: "/api/work/files/01JWXRKF11E000000000000000",
  }),
];
