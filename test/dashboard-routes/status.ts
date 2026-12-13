import { api, type RouteEntry } from "./entry";

export const STATUS_ROUTES: RouteEntry[] = [
  api("GET", "/api/status", "removed", "PAS-907", {
    via: null,
    sample: "/api/status",
    member: 404,
  }),
  api("GET", "/api/status/items/:id", "removed", "PAS-907", {
    via: null,
    sample: "/api/status/items/PAS-1",
    member: 404,
  }),
];
