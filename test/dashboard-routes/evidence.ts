import { api, type RouteEntry } from "./entry";

export const EVIDENCE_ROUTES: RouteEntry[] = [
  api("GET", "/api/evidence", "canonical", "PAS-906", { sample: "/api/evidence", member: 200 }),
  api("GET", "/api/evidence/:id/metadata", "canonical", "PAS-906", {
    via: "/api/evidence",
    sample: "/api/evidence/{evidence}/metadata",
    member: 200,
  }),
  api("GET", "/api/evidence/:id", "preserved", "src/evidence", {
    sample: "/api/evidence/{evidence}",
    member: 200,
  }),
  api("GET HEAD", "/api/evidence/*", "preserved", "src/evidence"),
  api("POST", "/api/evidence-uploads/retry", "preserved", "src/evidence", {
    sample: "/api/evidence-uploads/retry",
  }),
];
