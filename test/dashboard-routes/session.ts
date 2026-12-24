import { api, type RouteEntry } from "./entry";

export const SESSION_ROUTES: RouteEntry[] = [
  api("POST", "/api/session/messages", "canonical", "PAS-4176", {
    sample: "/api/session/messages",
  }),
];
