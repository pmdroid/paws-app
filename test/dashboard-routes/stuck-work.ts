import { api, type RouteEntry } from "./entry";

export const STUCK_WORK_ROUTES: RouteEntry[] = [
  api("GET", "/api/stuck-work", "canonical", "src/liveness", {
    sample: "/api/stuck-work",
    member: 403,
  }),
];
