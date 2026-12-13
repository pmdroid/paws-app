import { api, type RouteEntry } from "./entry";

export const EXECUTION_CONTROLS_ROUTES: RouteEntry[] = [
  api("GET POST", "/api/execution-controls", "preserved", "src/execution-controls", {
    sample: "/api/execution-controls",
  }),
];
