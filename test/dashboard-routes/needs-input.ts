import { api, type RouteEntry } from "./entry";

export const NEEDS_INPUT_ROUTES: RouteEntry[] = [
  api("GET", "/api/needs-input", "canonical", "PAS-4177", { sample: "/api/needs-input" }),
  api("POST", "/api/needs-input/seen", "canonical", "PAS-4495", {
    sample: "/api/needs-input/seen",
  }),
];
