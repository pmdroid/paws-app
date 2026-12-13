import { api, type RouteEntry } from "./entry";

export const SETTINGS_STORAGE_CLEANUP_ROUTES: RouteEntry[] = [
  api("GET", "/api/settings/storage-cleanup", "preserved", "src/settings", {
    sample: "/api/settings/storage-cleanup",
  }),
  api("PUT", "/api/settings/storage-cleanup", "preserved", "src/settings", {
    sample: "/api/settings/storage-cleanup",
  }),
  api("GET", "/api/settings/storage-cleanup/preview", "preserved", "src/settings", {
    sample: "/api/settings/storage-cleanup/preview",
  }),
  api("POST", "/api/settings/storage-cleanup/preview", "preserved", "src/settings", {
    sample: "/api/settings/storage-cleanup/preview",
  }),
  api("POST", "/api/settings/storage-cleanup/run", "preserved", "src/settings", {
    sample: "/api/settings/storage-cleanup/run",
  }),
  api("GET", "/api/settings/storage-cleanup/history", "preserved", "src/settings", {
    sample: "/api/settings/storage-cleanup/history",
  }),
];
