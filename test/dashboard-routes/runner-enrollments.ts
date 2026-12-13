import { api, type RouteEntry } from "./entry";

export const RUNNER_ENROLLMENTS_ROUTES: RouteEntry[] = [
  api("POST", "/api/runner-enrollments", "delegated", "src/runner-control"),
];
