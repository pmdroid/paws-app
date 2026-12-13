import { api, type RouteEntry } from "./entry";

export const BLOCKER_CHECKS_ROUTES: RouteEntry[] = [
  api("POST", "/api/blocker-checks", "preserved", "src/intake", {
    sample: "/api/blocker-checks",
  }),
];
