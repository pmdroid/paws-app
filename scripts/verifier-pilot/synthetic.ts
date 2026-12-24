import type { Launcher, Scenario } from "./report";

export const scenarios: readonly Scenario[] = [
  {
    id: "added",
    text: "The new route returns ready.",
    probe: { path: "/added", expectedBody: "ready" },
  },
  {
    id: "broken",
    text: "The existing route still works.",
    mustKeep: true,
    probe: { path: "/broken", expectedBody: "ready" },
  },
  {
    id: "kept",
    text: "Health checks keep working.",
    mustKeep: true,
    probe: { path: "/health", expectedBody: "ready" },
  },
  {
    id: "unchanged",
    text: "Health checks are new.",
    probe: { path: "/health", expectedBody: "ready" },
  },
  {
    id: "absent",
    text: "The missing route exists.",
    probe: { path: "/absent", expectedBody: "ready" },
  },
  {
    id: "weak",
    text: "Checking status alone accepts an empty response.",
    probe: { path: "/health" },
  },
  { id: "hang", text: "The slow route responds.", probe: { path: "/hang", expectedBody: "ready" } },
  { id: "no-probe", text: "A scenario without a check has no result." },
];

export const launcher: Launcher = (target) => {
  const pending = Promise.withResolvers<Response>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (target === "empty") return new Response("");
      const path = new URL(request.url).pathname;
      if (path === "/hang" && target === "new") return pending.promise;
      if (
        path === "/health" ||
        (path === "/added" && target === "new") ||
        (path === "/broken" && target === "old")
      )
        return new Response("ready");
      return new Response("missing", { status: 404 });
    },
  });
  return {
    port: server.port!,
    async close() {
      pending.resolve(new Response(null, { status: 503 }));
      await server.stop(true);
    },
  };
};
