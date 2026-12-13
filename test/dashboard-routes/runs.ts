import { api, type RouteEntry } from "./entry";

export const RUNS_ROUTES: RouteEntry[] = [
  api("GET", "/api/runs/transcript", "preserved", "src/dashboard", {
    sample: "/api/runs/transcript?run={run}",
  }),
];
