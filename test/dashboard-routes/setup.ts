import { api, type RouteEntry } from "./entry";

export const SETUP_ROUTES: RouteEntry[] = [
  api("GET", "/api/setup", "canonical", "PAS-3416", { sample: "/api/setup", member: 200 }),
];
