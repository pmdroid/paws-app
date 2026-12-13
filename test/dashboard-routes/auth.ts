import { api, type RouteEntry } from "./entry";

export const AUTH_ROUTES: RouteEntry[] = [
  api("GET", "/api/auth/session", "delegated", "src/workspace", { sample: "/api/auth/session" }),
  api("POST", "/api/auth/logout", "delegated", "src/workspace", { sample: "/api/auth/logout" }),
];
