import { createHealthReport, type HealthOptions } from "./health";

const LOOPBACK = "127.0.0.1";

export function startHealthServer(
  options: { port: number } & Omit<HealthOptions, "linearWebhook" | "githubWebhook">,
): Bun.Server<undefined> {
  const health = createHealthReport({ ...options, linearWebhook: false, githubWebhook: false });
  return Bun.serve({
    hostname: LOOPBACK,
    port: options.port,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (request.method !== "GET" || path !== "/health")
        return new Response("Not found.", { status: 404 });
      const report = await health();
      return Response.json(report, {
        status: report.ok ? 200 : 503,
        headers: { "cache-control": "no-store" },
      });
    },
  });
}
