import { api, type RouteEntry } from "./entry";

export const LINEAR_ROUTES: RouteEntry[] = [
  api("GET", "/api/linear/artifacts/*", "preserved", "src/dashboard"),
  api("GET POST", "/api/linear/sessions", "preserved", "src/dashboard", {
    sample: "/api/linear/sessions",
  }),
];
