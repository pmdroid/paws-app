import { api, type RouteEntry } from "./entry";

export const WORK_ROUTES: RouteEntry[] = [
  api("GET", "/api/work", "canonical", "PAS-4222", { sample: "/api/work" }),
  api("POST", "/api/work", "canonical", "PAS-4222", { sample: "/api/work" }),
];
