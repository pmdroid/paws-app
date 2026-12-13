import { api, type RouteEntry } from "./entry";

export const ALIASES_ROUTES: RouteEntry[] = [
  api("GET", "/api/aliases/:kind/:id", "canonical", "PAS-902", {
    via: "/api/aliases",
    sample: "/api/aliases/runs/{run}",
    member: 200,
  }),
];
