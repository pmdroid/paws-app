import { api, type RouteEntry } from "./entry";

export const CLOSEOUT_ARTIFACT_ROUTES: RouteEntry[] = [
  api("GET", "/api/closeout-artifact", "preserved", "src/dashboard", {
    sample: "/api/closeout-artifact",
  }),
];
