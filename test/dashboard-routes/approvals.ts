import { api, type RouteEntry } from "./entry";

export const APPROVAL_ROUTES: RouteEntry[] = [
  api("GET", "/api/approvals", "canonical", "PAS-4914", { sample: "/api/approvals", member: 200 }),
  api("GET", "/api/approvals/:id", "canonical", "PAS-4914", {
    via: "/api/approvals",
    sample: "/api/approvals/unknown",
    member: 404,
  }),
];
