import { api, type RouteEntry } from "./entry";

export const MERGE_QUEUE_ROUTES: RouteEntry[] = [
  api("GET", "/api/merge-queue", "canonical", "PAS-905", {
    sample: "/api/merge-queue",
    member: 200,
  }),
];
