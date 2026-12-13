import { api, type RouteEntry } from "./entry";

export const RETROS_ROUTES: RouteEntry[] = [
  api("*", "/api/retros/*", "delegated", "src/retros"),
  api("GET PUT", "/api/retros/settings", "delegated", "src/retros", {
    sample: "/api/retros/settings",
  }),
  api("GET PUT", "/api/retros/schedule", "delegated", "src/retros", {
    sample: "/api/retros/schedule",
  }),
  api("POST", "/api/retros/runs", "delegated", "src/retros", { sample: "/api/retros/runs" }),
  api("POST", "/api/retros/preview", "delegated", "src/retros", {
    sample: "/api/retros/preview",
  }),
  api("GET", "/api/retros/history", "delegated", "src/retros", { sample: "/api/retros/history" }),
  api("GET", "/api/retros/reports/:id", "delegated", "src/retros", {
    sample: "/api/retros/reports/{run}",
  }),
  ...["digest", "report", "prompt", "settings", "items/:item/evidence"].map((file) =>
    api("GET", `/api/retros/reports/:id/${file}`, "delegated", "src/retros", {
      via: "/api/retros/reports/:id",
    }),
  ),
];
