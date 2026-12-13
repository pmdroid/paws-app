import { api, type RouteEntry } from "./entry";

export const FINDINGS_ROUTES: RouteEntry[] = [
  api("GET POST", "/api/findings", "preserved", "src/dashboard", { sample: "/api/findings" }),
];
