import { api, type RouteEntry } from "./entry";

export const VISUAL_REVIEW_CHANGES_ROUTES: RouteEntry[] = [
  api("POST", "/api/visual-review-changes", "preserved", "src/evidence", {
    sample: "/api/visual-review-changes",
  }),
];
