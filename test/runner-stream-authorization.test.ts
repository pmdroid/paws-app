import { afterAll, beforeAll, expect, test } from "bun:test";
import { X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createSecureServer } from "node:http2";
import { Agent, request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TLSSocket } from "node:tls";
import { requestBytes, requestJson, requestStream } from "../src/runner-daemon/transport";
import {
  createRunnerKey,
  initializeRunnerAuthority,
  startRunnerListener,
} from "../src/runner-identity";
import { serverIdentity } from "./local/runner-daemon";

let root = "";
let ca = "";
let server = { key: "", cert: "" };
let key = "";
let certificates: { pem: string; fingerprint: string }[] = [];

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "paws-runner-stream-auth-"));
  const authority = await initializeRunnerAuthority(join(root, "issuer"));
  const client = await createRunnerKey(join(root, "client"));
  certificates = [await authority.issue(client.csr), await authority.issue(client.csr)];
  key = readFileSync(client.keyPath, "utf8");
  server = await serverIdentity(join(root, "server"));
  ca = authority.certificate;
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

function chunks(count: number) {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index === count) return controller.close();
      controller.enqueue(new Uint8Array(1024).fill(index++ % 256));
    },
  });
}

function download(port: number, agent: Agent) {
  return new Promise<{ status: number; bytes: number; cut: boolean }>((resolve) => {
    let status = 0;
    let bytes = 0;
    const req = request(
      {
        hostname: "localhost",
        port,
        path: "/stream",
        ca: server.cert,
        cert: certificates[0]!.pem,
        key,
        agent,
      },
      (response) => {
        status = response.statusCode ?? 0;
        response.on("data", (data: Buffer) => (bytes += data.length));
        response.on("end", () => resolve({ status, bytes, cut: false }));
        response.on("error", () => resolve({ status, bytes, cut: true }));
        response.on("aborted", () => resolve({ status, bytes, cut: true }));
      },
    );
    req.on("error", () => resolve({ status, bytes, cut: true }));
    req.end();
  });
}

test("streamed runner requests parse once per connection and look up the runner once per request", async () => {
  let parses = 0;
  let lookups = 0;
  const runner = { id: "runner" };
  const lookup = new Map([[certificates[0]!.fingerprint, runner]]);
  const listener = await startRunnerListener({
    tls: { ...server, ca },
    log: () => {},
    parseCertificate(raw) {
      parses++;
      return new X509Certificate(raw);
    },
    authorize(peer) {
      lookups++;
      return lookup.get(peer.fingerprint) ?? false;
    },
    async fetch(_input, _peer, authenticatedRunner) {
      expect(authenticatedRunner).toBe(runner);
      return new Response(chunks(40));
    },
  });
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  try {
    for (const requestCount of [1, 2]) {
      expect(await download(listener.port, agent)).toEqual({
        status: 200,
        bytes: 40 * 1024,
        cut: false,
      });
      expect(parses).toBe(1);
      expect(lookups).toBe(requestCount);
    }
    lookup.clear();
    expect((await download(listener.port, agent)).status).toBe(403);
    expect(parses).toBe(1);
    expect(lookups).toBe(3);
  } finally {
    agent.destroy();
    await listener.stop();
  }
});

test("runner daemon requests reuse one mTLS connection per identity", async () => {
  let handshakes = 0;
  const tls = createSecureServer(
    {
      ...server,
      ca,
      requestCert: true,
      rejectUnauthorized: true,
      allowHTTP1: true,
      ALPNProtocols: ["http/1.1"],
      minVersion: "TLSv1.3",
    },
    (req, res) => {
      const fingerprint = (req.socket as TLSSocket).getPeerCertificate().fingerprint256;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ fingerprint }));
    },
  );
  const sockets = new Set<TLSSocket>();
  tls.on("secureConnection", (socket: TLSSocket) => {
    handshakes++;
    sockets.add(socket);
  });
  await new Promise<void>((resolve) => tls.listen(0, "127.0.0.1", resolve));
  const address = tls.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  const call = (index: number, method: "GET" | "POST" = "GET") => ({
    origin: `https://localhost:${address.port}`,
    path: "/v1/commands",
    method,
    ...(method === "POST" ? { body: { at: index } } : {}),
    serverCa: server.cert,
    identity: { key, certificate: certificates[index]!.pem },
  });
  try {
    for (const method of ["GET", "POST", "GET"] as const)
      expect(await requestJson(call(0, method))).toEqual({
        fingerprint: certificates[0]!.fingerprint,
      });
    await requestBytes(call(0), "application/json", 1024);
    await requestStream(call(0), "application/json", 1024, () => {}, 5_000);
    expect(handshakes).toBe(1);
    expect(await requestJson(call(1))).toEqual({ fingerprint: certificates[1]!.fingerprint });
    expect(handshakes).toBe(2);
  } finally {
    const closed = new Promise<void>((resolve) => tls.close(() => resolve()));
    for (const socket of sockets) socket.destroy();
    await closed;
  }
});

test("a daemon request after the listener drops its pooled connection opens a fresh one", async () => {
  let served = 0;
  const listener = await startRunnerListener({
    tls: { ...server, ca },
    log: () => {},
    authorize: () => true,
    async fetch() {
      served++;
      return Response.json({ served });
    },
  });
  const call = {
    origin: `https://localhost:${listener.port}`,
    path: "/v1/health",
    method: "POST" as const,
    body: {},
    serverCa: server.cert,
    identity: { key, certificate: certificates[0]!.pem },
  };
  try {
    expect(await requestJson(call)).toEqual({ served: 1 });
    await listener.reload({ ...server, ca });
    expect(await requestJson(call)).toEqual({ served: 2 });
    expect(await requestBytes(call, "application/json", 1024)).toBeInstanceOf(Buffer);
  } finally {
    await listener.stop();
  }
});
