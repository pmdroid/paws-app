import { api, type RouteEntry } from "./entry";

export const QUESTIONS_ROUTES: RouteEntry[] = [
  api("POST", "/api/questions/preview", "canonical", "src/server", {
    sample: "/api/questions/preview",
  }),
  api("GET", "/api/questions", "canonical", "PAS-904", { sample: "/api/questions", member: 200 }),
  api("GET", "/api/questions/:id", "canonical", "PAS-904", {
    via: "/api/questions",
    sample: "/api/questions/q-PAS-1",
    member: 200,
  }),
  api("POST", "/api/questions/answer", "preserved", "src/questions", {
    sample: "/api/questions/answer",
  }),
];
