import { api, type RouteEntry } from "./entry";

export const FOLLOW_UPS_ROUTES: RouteEntry[] = [
  api("POST", "/api/follow-ups/start", "canonical", "src/follow-ups", {
    sample: "/api/follow-ups/start",
  }),
  api("POST", "/api/follow-ups/dismiss", "canonical", "src/follow-ups", {
    sample: "/api/follow-ups/dismiss",
  }),
];
