import { afterAll, expect, test } from "bun:test";
import { X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { Agent, get } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPublicTls, type PublicTls } from "../src/deployment";
import {
  createRunnerKey,
  initializeRunnerAuthority,
  startRunnerListener,
} from "../src/runner-identity";
import { startServer } from "../src/server";
import { createPublicTlsFixture } from "./local/public-tls";
const root = mkdtempSync(join(tmpdir(), "paws-tls-reload-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
function fixture(name: string) {
  const files = createPublicTlsFixture(join(root, name));
  return { files, tls: loadPublicTls({ ...files, PAWS_PUBLIC_DASHBOARD: "1" })! };
}
function fingerprint(cert: string) {
  return new X509Certificate(cert).fingerprint256;
}
function start(tls: PublicTls, onboarding = async () => new Response("ok")) {
  return startServer({ hostname: "127.0.0.1", port: 0, tls, webhooks: false, onboarding });
}
type GetOptions = { agent?: Agent | false; cert?: string; key?: string };
function tlsGet(port: number, ca: string, options: GetOptions = {}) {
  return new Promise<{ status: number; fingerprint: string }>((resolve, reject) => {
    const request = get(
      {
        hostname: "127.0.0.1",
        port,
        path: "/health",
        ca,
        rejectUnauthorized: true,
        agent: options.agent ?? false,
        ...options,
      },
      (response) => {
        const peer = (response.socket as import("node:tls").TLSSocket).getPeerCertificate();
        response.resume();
        response.on("end", () =>
          resolve({ status: response.statusCode ?? 0, fingerprint: peer.fingerprint256 }),
        );
        response.on("error", reject);
      },
    );
    request.setTimeout(5_000, () => request.destroy(new Error("TLS request timed out")));
    request.on("error", reject);
  });
}
test("startServer swaps TLS on reload, keeps in-flight requests and frees the port on stop", async () => {
  const a = fixture("server-a");
  const b = fixture("server-b");
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let first = true;
  const server = start(a.tls, async () => {
    if (first) {
      first = false;
      entered.resolve();
      await release.promise;
    }
    return new Response("ok");
  });
  const port = server.port!;
  try {
    const inFlight = tlsGet(port, a.tls.cert);
    await entered.promise;
    await server.reloadTls(b.tls);
    expect(server.port).toBe(port);
    expect((await tlsGet(port, b.tls.cert)).fingerprint).toBe(fingerprint(b.tls.cert));
    release.resolve();
    expect((await inFlight).status).toBe(200);
  } finally {
    release.resolve();
    await server.stop(true);
  }
  const rebound = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response("free") });
  rebound.stop(true);
});
test("reloadTls rejects an invalid pair, keeps the old certificate and applies back-to-back reloads", async () => {
  const a = fixture("invalid-a");
  const b = fixture("invalid-b");
  const c = fixture("back-to-back-c");
  const server = start(a.tls);
  try {
    await expect(
      server.reloadTls({
        key: readFileSync(b.files.PAWS_TLS_KEY_PATH, "utf8"),
        cert: a.tls.cert,
      }),
    ).rejects.toThrow();
    expect((await tlsGet(server.port!, a.tls.cert)).fingerprint).toBe(fingerprint(a.tls.cert));
    await Promise.all([server.reloadTls(b.tls), server.reloadTls(c.tls)]);
    expect((await tlsGet(server.port!, c.tls.cert)).fingerprint).toBe(fingerprint(c.tls.cert));
  } finally {
    await server.stop(true);
  }
});
test("runner listener keeps an open connection and presents the new certificate after reload", async () => {
  const a = fixture("runner-a");
  const b = fixture("runner-b");
  const authority = await initializeRunnerAuthority(join(root, "runner-authority"));
  const client = await createRunnerKey(join(root, "runner-client"));
  const certificate = await authority.issue(client.csr);
  const key = readFileSync(client.keyPath, "utf8");
  const listener = await startRunnerListener({
    tls: { ...a.tls, ca: authority.certificate },
    log: () => {},
    authorize: () => true,
    fetch: async () => Response.json({ ok: true }),
  });
  const agent = new Agent({
    keepAlive: true,
    maxSockets: 1,
    ca: a.tls.cert,
    cert: certificate.pem,
    key,
  });
  const call = (port: number, ca: string, options: Parameters<typeof tlsGet>[2] = {}) =>
    tlsGet(port, ca, { cert: certificate.pem, key, ...options });
  try {
    expect((await call(listener.port, a.tls.cert, { agent })).status).toBe(200);
    await listener.reload({ ...b.tls, ca: authority.certificate });
    expect((await call(listener.port, a.tls.cert, { agent })).status).toBe(200);
    const fresh = await call(listener.port, b.tls.cert);
    expect(fresh.fingerprint).toBe(fingerprint(b.tls.cert));
  } finally {
    agent.destroy();
    await listener.stop();
  }
});
