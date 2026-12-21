import { api, type RouteEntry } from "./entry";

export const SESSION_ROUTES: RouteEntry[] = [
  api("GET", "/api/session", "canonical", "PAS-4169", { sample: "/api/session" }),
  api("POST", "/api/session/messages", "canonical", "PAS-4176", {
    sample: "/api/session/messages",
  }),
];
