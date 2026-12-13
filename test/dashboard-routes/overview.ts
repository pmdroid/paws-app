import { api, type RouteEntry } from "./entry";

export const OVERVIEW_ROUTES: RouteEntry[] = [
  api("GET", "/api/overview", "canonical", "PAS-2030", { sample: "/api/overview", member: 200 }),
];
