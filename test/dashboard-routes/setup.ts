import { api, type RouteEntry } from "./entry";

export const SETUP_ROUTES: RouteEntry[] = [
  api("PUT", "/api/setup/onboarding", "canonical", "PAS-4996", { sample: "/api/setup/onboarding" }),
  api("GET", "/api/setup", "canonical", "PAS-3416", { sample: "/api/setup", member: 200 }),
];
