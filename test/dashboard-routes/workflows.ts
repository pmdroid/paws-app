import { api, type RouteEntry } from "./entry";

const PATH = "/api/workflows";
const RUN = "01J00000000000000000000000";
const under = (method: Parameters<typeof api>[0], path: string, sample = path) =>
  api(method, `${PATH}${path}`, "canonical", "src/workflows", {
    ...{ via: PATH, sample: `${PATH}${sample}` },
  });

export const WORKFLOWS_ROUTES: RouteEntry[] = [
  api("GET", PATH, "canonical", "src/workflows", { sample: PATH }),
  under("POST", "/read"),
  under("GET", "/waiting"),
  under("GET", "/runs"),
  under("GET", "/runs/:run", `/runs/${RUN}`),
  under("POST", "/runs/:run", `/runs/${RUN}`),
  under("GET", "/settings"),
  under("PUT", "/source"),
  under("PUT", "/teams/:team", "/teams/support"),
  under("DELETE", "/teams/:team", "/teams/support"),
];
