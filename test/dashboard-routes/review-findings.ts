import { api, type RouteEntry } from "./entry";

export const REVIEW_FINDINGS_ROUTES: RouteEntry[] = [
  api("POST", "/api/review-findings/acceptance", "preserved", "src/finding-issues", {
    sample: "/api/review-findings/acceptance",
  }),
  api("POST", "/api/review-findings/issues", "preserved", "src/finding-issues", {
    sample: "/api/review-findings/issues",
  }),
];
