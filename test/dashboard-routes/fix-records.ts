import { api, type RouteEntry } from "./entry";

export const FIX_RECORDS_ROUTES: RouteEntry[] = [
  api("GET", "/api/fix-records", "removed", "PAS-2963", {
    via: null,
    sample: "/api/fix-records?reason=ci",
    member: 404,
  }),
];
