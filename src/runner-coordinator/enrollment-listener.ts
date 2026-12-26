import { createSecureContext } from "node:tls";
import { journalCaught } from "../journal";

/* Security: Issue VMs reach this address, so it serves the enrollment request and nothing of the dashboard. */
export type RunnerEnrollmentListener = Readonly<{
  hostname: string;
  port: number;
  tls: Readonly<{ cert: string; key: string }>;
}>;

const ENROLLMENT_PATH = "/api/runner-enrollments";

export async function startEnrollmentListener(
  options: RunnerEnrollmentListener,
  enroll: (request: Request) => Promise<Response>,
) {
  const serve = (port: number, { cert, key }: RunnerEnrollmentListener["tls"]) =>
    Bun.serve({
      hostname: options.hostname,
      port,
      tls: { cert, key },
      development: false,
      reusePort: false,
      maxRequestBodySize: 65_536,
      fetch: (request) =>
        request.method === "POST" && new URL(request.url).pathname === ENROLLMENT_PATH
          ? enroll(request)
          : notFound(),
      error(error: unknown) {
        journalCaught(error, "enrollment-listener.enroll", null);
        return Response.json({ error: "Enrollment failed." }, { status: 500 });
      },
    });
  let server = serve(options.port, options.tls);
  const draining = new Map<typeof server, Promise<unknown>>();
  const port = server.port!;
  return {
    port,
    async reload(tls: RunnerEnrollmentListener["tls"]) {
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

/* Why: A VM that joins a tailnet asks `/health` on this address and takes any answer that names Paws as proof that it can reach it. */
function notFound(): Response {
  return Response.json(
    { service: "paws", error: "Not found." },
    { status: 404, headers: { "cache-control": "no-store" } },
  );
}
