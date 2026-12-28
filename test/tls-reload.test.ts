import { afterAll, expect, test } from "bun:test";
import { X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { get } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPublicTls } from "../src/deployment";
import { startServer } from "../src/server";
import { createPublicTlsFixture } from "./local/public-tls";

const root = mkdtempSync(join(tmpdir(), "paws-tls-reload-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
function fixture(name: string) {
  const files = createPublicTlsFixture(join(root, name));
  return { files, tls: loadPublicTls({ ...files, PAWS_PUBLIC_DASHBOARD: "1" })! };
}
const fp = (cert: string) => new X509Certificate(cert).fingerprint256;
function tlsGet(port: number, ca: string) {
  return new Promise<{ status: number; fingerprint: string }>((resolve, reject) => {
    get(
      `https://127.0.0.1:${port}/`,
      { ca, rejectUnauthorized: true, agent: false },
      (response) => {
        const peer = (response.socket as import("node:tls").TLSSocket).getPeerCertificate();
        response.resume();
        response.on("end", () =>
          resolve({ status: response.statusCode ?? 0, fingerprint: peer.fingerprint256 }),
        );
        response.on("error", reject);
      },
    ).on("error", reject);
  });
}
test("startServer reloads TLS in place", async () => {
  const a = fixture("a"),
    b = fixture("b"),
    c = fixture("c");
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let first = true;
  const server = startServer({
    hostname: "127.0.0.1",
    port: 0,
    tls: a.tls,
    webhooks: false,
    connectedApp: async () => {
      if (!first) return new Response("ok");
      first = false;
      entered.resolve();
      await release.promise;
      return new Response("ok");
    },
  });
  const port = server.port!;
  try {
    const inFlight = tlsGet(port, a.tls.cert);
    await entered.promise;
    const bad = { key: readFileSync(b.files.PAWS_TLS_KEY_PATH, "utf8"), cert: a.tls.cert };
    await expect(server.reloadTls(bad)).rejects.toThrow();
    expect((await tlsGet(port, a.tls.cert)).fingerprint).toBe(fp(a.tls.cert));
    await server.reloadTls(b.tls);
    expect(server.port).toBe(port);
    expect((await tlsGet(port, b.tls.cert)).fingerprint).toBe(fp(b.tls.cert));
    release.resolve();
    expect((await inFlight).status).toBe(200);
    await Promise.all([server.reloadTls(a.tls), server.reloadTls(c.tls)]);
    expect((await tlsGet(port, c.tls.cert)).fingerprint).toBe(fp(c.tls.cert));
  } finally {
    release.resolve();
    await server.stop(true);
  }
  Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response("free") }).stop(true);
});
