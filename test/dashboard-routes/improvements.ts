import { api, type RouteEntry } from "./entry";

export const IMPROVEMENTS_ROUTES: RouteEntry[] = [
  api("GET", "/api/improvements", "delegated", "src/improvements", {
    sample: "/api/improvements",
  }),
  api("*", "/api/improvements/*", "delegated", "src/improvements", {
    via: "/api/improvements/",
  }),
  api("GET", "/api/improvements/:id", "delegated", "src/improvements", {
    sample: "/api/improvements/{run}",
  }),
  api("POST", "/api/improvements/:id/decision", "delegated", "src/improvements", {
    sample: "/api/improvements/{run}/decision",
  }),
  api("GET", "/api/improvements/attention", "delegated", "src/improvements", {
    sample: "/api/improvements/attention",
  }),
  api("GET", "/api/improvements/:id/follow-through", "delegated", "src/improvements", {
    sample: "/api/improvements/{run}/follow-through",
  }),
  ...["delegate", "verification", "criterion", "recovery"].map((action) =>
    api("POST", `/api/improvements/:id/${action}`, "delegated", "src/improvements"),
  ),
  api("POST", "/api/improvements/:id/deliveries/:delivery/retry", "delegated", "src/improvements"),
  api("POST", "/api/improvements/:id/deliveries/:delivery/cancel", "delegated", "src/improvements"),
  api(
    "POST",
    "/api/improvements/:id/deliveries/:delivery/destination",
    "delegated",
    "src/improvements",
  ),
];
