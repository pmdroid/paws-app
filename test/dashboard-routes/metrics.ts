import { api, type RouteEntry } from "./entry";

export const METRICS_ROUTES: RouteEntry[] = [
  api("GET", "/api/metrics", "preserved", "src/settings", {
    sample: "/api/metrics?names=http.request&step=hour",
  }),
  api("GET", "/api/metrics/stages", "preserved", "src/settings", {
    sample: "/api/metrics/stages?repository=acme/app",
  }),
];
