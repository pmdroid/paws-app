import { api, type RouteEntry } from "./entry";

export const FINDING_GROUPS_ROUTES: RouteEntry[] = [
  api("GET POST", "/api/finding-groups", "preserved", "src/dashboard", {
    sample: "/api/finding-groups",
  }),
];
