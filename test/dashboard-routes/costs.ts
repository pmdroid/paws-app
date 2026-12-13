import { api, type RouteEntry } from "./entry";

export const COSTS_ROUTES: RouteEntry[] = [
  api("GET", "/api/costs", "canonical", "src/costs", { sample: "/api/costs" }),
];
