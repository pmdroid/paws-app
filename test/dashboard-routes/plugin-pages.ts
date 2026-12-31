import { api, type RouteEntry } from "./entry";

export const PLUGIN_PAGES_ROUTES: RouteEntry[] = [
  api("GET", "/api/plugin-pages", "canonical", "src/plugin-pages", { sample: "/api/plugin-pages" }),
  api("GET", "/api/plugin-pages/:plugin", "canonical", "src/plugin-pages", {
    ...{ via: "/api/plugin-pages", sample: "/api/plugin-pages/findings" },
  }),
  api("GET", "/api/plugin-pages/:plugin/rows/:row", "canonical", "src/plugin-pages", {
    ...{ via: "/api/plugin-pages", sample: "/api/plugin-pages/findings/rows/1" },
  }),
  api("POST", "/api/plugin-pages/:plugin/rows/:row/helper", "canonical", "src/plugin-pages", {
    ...{ via: "/api/plugin-pages", sample: "/api/plugin-pages/findings/rows/1/helper" },
  }),
  api("POST", "/api/plugin-pages/:plugin/press", "canonical", "src/plugin-pages", {
    ...{ via: "/api/plugin-pages", sample: "/api/plugin-pages/findings/press" },
  }),
];
