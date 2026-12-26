import { api, type RouteEntry } from "./entry";

export const AGENTS_ROUTES: RouteEntry[] = [
  api("GET", "/api/agents", "canonical", "src/server", { sample: "/api/agents", member: 200 }),
];
