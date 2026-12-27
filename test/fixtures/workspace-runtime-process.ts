import { sql } from "drizzle-orm";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { request } from "node:https";
import { join } from "node:path";
import { setupLink } from "../../src/onboarding";
import type { HealthReport } from "../../src/server";
import { startPaws } from "../../src/index";
import { mockGitHubSignInFetch } from "./github-sign-in";

const mode = process.argv[2]!;
const failures: unknown[] = [];
process.on("unhandledRejection", (error) => failures.push(String(error)));
const source: Record<string, string | undefined> = {
  ...process.env,
  PAWS_PORT: "0",
  PAWS_HOST: "127.0.0.1",
};
if (mode === "no-tls") {
  let error: unknown;
  try {
    await startPaws(source);
  } catch (caught) {
    error = caught;
  }
  const opened =
    existsSync(join(source.PAWS_HOME!, "paws.db")) || existsSync(join(source.PAWS_HOME!, "pglite"));
  console.log(
    JSON.stringify([
      {
        name: "public opt-in without TLS fails before opening the database or listener",
        passed: error instanceof Error && error.message.includes("TLS") && !opened,
        observed: { error: String(error), opened },
      },
    ]),
  );
  process.exit(0);
}
if (mode === "legacy") source.PAWS_HOST = "0.0.0.0";
if (mode === "public") {
  const reservation = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(null),
  });
  source.PAWS_PORT = String(reservation.port);
  source.PAWS_PUBLIC_URL = `https://127.0.0.1:${reservation.port}`;
  await reservation.stop(true);
}
const runtimeNativeFetch = fetch;
globalThis.fetch = mockGitHubSignInFetch;
const paws = await startPaws(source, {
  healthStatfs: () => ({ bavail: 100 * 1024 ** 3, blocks: 200 * 1024 ** 3, bsize: 1 }),
});
const tls = source.PAWS_PUBLIC_DASHBOARD === "1";
const origin = `${tls ? "https" : "http"}://127.0.0.1:${paws.server.port}`;
const observations: { name: string; passed: boolean; observed: unknown }[] = [];
const observe = (name: string, passed: boolean, observed: unknown) =>
  observations.push({ name, passed, observed });

async function read(path: string, cookie?: string, form?: URLSearchParams) {
  if (!tls) {
    const response = await runtimeNativeFetch(`${origin}${path}`);
    return { status: response.status, body: await response.text(), cookie: null, location: null };
  }
  return new Promise<{
    status: number;
    body: string;
    cookie: string | null;
    location: string | null;
  }>((resolve, reject) => {
    const options = {
      hostname: "127.0.0.1",
      port: paws.server.port,
      path,
      ca: readFileSync(source.PAWS_TLS_CERT_PATH!),
      rejectUnauthorized: true,
      method: form ? "POST" : "GET",
      headers: {
        accept: "text/html",
        ...(form ? { origin, "content-type": "application/x-www-form-urlencoded" } : {}),
        ...(cookie ? { cookie } : {}),
      },
    };
    const receive = (response: import("node:http").IncomingMessage) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => (text += chunk));
      response.on("end", () =>
        resolve({
          status: response.statusCode!,
          body: text,
          cookie:
            response.headers["set-cookie"]?.find((entry) =>
              entry.startsWith("__Host-paws-session="),
            ) ??
            response.headers["set-cookie"]?.[0] ??
            null,
          location: response.headers.location ?? null,
        }),
      );
      response.on("error", reject);
    };
    const req = request(options, receive);
    req.setTimeout(5000, () => req.destroy(new Error("Local HTTPS timed out")));
    req.on("error", reject);
    req.end(form?.toString());
  });
}

try {
  const health = await read("/health");
  const healthReport = JSON.parse(health.body) as HealthReport;
  const status = await read("/api/issues");
  observe(
    mode === "legacy"
      ? "public URL alone opens nothing without a way to sign in"
      : "public opt-in protects production API over verified HTTPS",
    health.status === 200 &&
      healthReport.failedChecks.length === 0 &&
      paws.server.hostname === "127.0.0.1" &&
      status.status === (mode === "legacy" ? 503 : 401),
    {
      health: health.status,
      healthReport,
      status: status.status,
      hostname: paws.server.hostname,
      tls,
    },
  );
  if (mode === "public") {
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const path = setupLink(paws.paths.secretsDir, null);
    const page = await read(path);
    const begin = await read(
      "/setup",
      undefined,
      new URLSearchParams({
        token: new URL(path, origin).searchParams.get("token")!,
        appId: "1",
        clientId: "test-client",
        clientSecret: "fixture-secret",
        webhookSecret: "fixture-webhook",
        privateKeyPem: privateKey,
      }),
    );
    const redirect = new URL(begin.location!);
    const callback = await read(
      `/auth/github/callback?state=${encodeURIComponent(redirect.searchParams.get("state")!)}&code=owner`,
      begin.cookie!.split(";")[0],
    );
    const signedIn = await read("/api/auth/session", callback.cookie!.split(";")[0]);
    const identity = JSON.parse(signedIn.body) as {
      userId?: string;
      workspaceId?: string;
      role?: string;
    };
    observe(
      "production HTTPS composition completes GitHub sign-in and serves the verified workspace identity",
      page.status === 200 &&
        page.body.includes('name="privateKeyPem"') &&
        begin.status === 303 &&
        callback.status === 303 &&
        signedIn.status === 200 &&
        identity.role === "admin" &&
        !!identity.workspaceId &&
        !!identity.userId,
      {
        page: page.status,
        begin: begin.status,
        callback: callback.status,
        session: signedIn.status,
        principal: {
          userId: identity.userId,
          workspaceId: identity.workspaceId,
          role: identity.role,
        },
      },
    );
    let failedRoute;
    const alter = (statement: string) => paws.store.orm.execute(sql.raw(statement));
    await alter("ALTER TABLE work_item RENAME TO runtime_fault_item");
    try {
      failedRoute = await read("/api/issues", callback.cookie!.split(";")[0]);
    } finally {
      await alter("ALTER TABLE runtime_fault_item RENAME TO work_item");
    }
    const recovered = await read("/api/issues", callback.cookie!.split(";")[0]);
    const detailsVisible =
      failedRoute.body.includes("no such table") || failedRoute.body.includes("workspace-scope.ts");
    observe(
      "manual public startup hides route error details and recovers after a database fault",
      failedRoute.status === 500 && !detailsVisible && recovered.status === 200,
      { failed: failedRoute.status, detailsVisible, recovered: recovered.status },
    );
  }
  observe(
    "startup and GitHub sign-in have no unhandled rejections",
    failures.length === 0,
    failures,
  );
} finally {
  await paws.stop();
}
console.log(JSON.stringify(observations));
process.exit(0);
