import { api, type RouteEntry } from "./entry";

export const LINK_ASKS_ROUTES: RouteEntry[] = [
  api("POST", "/api/link-asks", "preserved", "src/questions", { sample: "/api/link-asks" }),
];
