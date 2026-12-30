import { api, type RouteEntry } from "./entry";

export const ALERTS_ROUTES: RouteEntry[] = [
  api("GET", "/api/alerts", "canonical", "src/alerts", { sample: "/api/alerts", member: 403 }),
  api("POST", "/api/alerts", "canonical", "src/alerts", { sample: "/api/alerts", member: 403 }),
];
