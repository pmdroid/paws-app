import { createSecureContext } from "node:tls";
import { journalCaught } from "../journal";
import { RUNNER_BODY_LIMIT, type RunnerApi } from "../runner-control";

/* Security: Issue VMs reach this address, so it serves the join request and the runners' own requests, and nothing of the dashboard. With `tls` null it serves plain HTTP, for an http PAWS_RUNNER_ENROLLMENT_URL. */
export type RunnerEnrollmentListener = Readonly<{
  hostname: string;
  port: number;
  tls: Readonly<{ cert: string; key: string }> | null;
}>;

type ListenerTls = NonNullable<RunnerEnrollmentListener["tls"]>;

const ENROLLMENT_PATH = "/api/runner-enrollments";
const ENROLLMENT_BODY_LIMIT = 65_536;

export async function startEnrollmentListener(
  options: RunnerEnrollmentListener,
  handlers: {
    enroll: (request: Request, plain: boolean) => Promise<Response>;
    api: RunnerApi["fetch"];
  },
) {
  // Security: Only this listener may pass runner requests that came over plain HTTP; the dashboard's own server never does.
  const plain = options.tls === null;
  const serve = (port: number, tls: ListenerTls | null) =>
    Bun.serve({
      hostname: options.hostname,
      port,
      ...(tls ? { tls: { cert: tls.cert, key: tls.key } } : {}),
      development: false,
      reusePort: false,
      maxRequestBodySize: RUNNER_BODY_LIMIT,
      fetch(request, server) {
        const path = new URL(request.url).pathname;
        if (path.startsWith("/v1/"))
          return handlers.api(request, (seconds) => server.timeout(request, seconds), plain);
        if (request.method !== "POST" || path !== ENROLLMENT_PATH) return notFound();
        return Number(request.headers.get("content-length") ?? 0) > ENROLLMENT_BODY_LIMIT
          ? new Response(null, { status: 413, headers: { connection: "close" } })
          : handlers.enroll(request, plain);
      },
      error(error: unknown) {
        journalCaught(error, "enrollment-listener.serve", null);
        return Response.json({ error: "The request failed." }, { status: 500 });
      },
    });
  let server = serve(options.port, options.tls);
  const draining = new Map<typeof server, Promise<unknown>>();
  const port = server.port!;
  return {
    port,
    async reload(tls: ListenerTls) {
      if (plain) return;
      createSecureContext({ cert: tls.cert, key: tls.key });
      const old = server;
      /* Security: The old server gives up the port before the new one takes it. Sharing it with reusePort would let a dashboard set to the same port answer here too. */
      const stopped = old.stop();
      server = serve(port, tls);
      draining.set(
        old,
        stopped
          .catch((error: unknown) => journalCaught(error, "enrollment-listener.stopOld", null))
          .finally(() => draining.delete(old)),
      );
    },
    async stop() {
      await Promise.all([server, ...draining.keys()].map((target) => target.stop(true)));
    },
  };
}

/* Why: A VM on a private network asks `/health` on this address and takes any answer that names Paws as proof that it can reach it. */
function notFound(): Response {
  return Response.json(
    { service: "paws", error: "Not found." },
    { status: 404, headers: { "cache-control": "no-store" } },
  );
}
