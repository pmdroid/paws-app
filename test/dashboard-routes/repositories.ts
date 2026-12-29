import { api, type RouteEntry } from "./entry";

export const REPOSITORIES_ROUTES: RouteEntry[] = [
  api("GET", "/api/repositories", "canonical", "src/repository-checks", {
    sample: "/api/repositories",
    member: 200,
  }),
  api("GET", "/api/repositories/:owner/:repo/checks", "canonical", "src/repository-checks", {
    sample: "/api/repositories/other/secret/checks",
    member: 404,
  }),
];
