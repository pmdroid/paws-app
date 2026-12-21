import { api, type RouteEntry } from "./entry";

export const WORK_ROUTES: RouteEntry[] = [
  api("POST", "/api/work/start", "canonical", "src/work-start", {
    sample: "/api/work/start",
  }),
  api("POST", "/api/work/dismiss", "canonical", "src/work-start", {
    sample: "/api/work/dismiss",
  }),
];
