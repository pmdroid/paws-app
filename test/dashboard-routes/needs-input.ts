import { api, type RouteEntry } from "./entry";

export const NEEDS_INPUT_ROUTES: RouteEntry[] = [
  api("GET", "/api/needs-input", "canonical", "PAS-4177", { sample: "/api/needs-input" }),
];
