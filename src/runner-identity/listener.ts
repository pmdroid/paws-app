import { journal, journalCaught } from "../journal";
import {
  CLOSEOUT_LIVE_OUTPUT_MAX_BYTES,
  CODE_HOST_READ_BODY_LIMIT,
  GIT_READ_BODY_LIMIT,
  isCodeHostReadPath,
  isGitReadPath,
} from "../runner-protocol";
import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import { createSecureServer, type Http2ServerRequest, type Http2ServerResponse } from "node:http2";
import { createSecureContext, type TLSSocket } from "node:tls";

export type RunnerPeer = { fingerprint: string; serial: string; notAfter: number };
export type RunnerTls = { key: string; cert: string; ca: string };
export type RunnerListener = {
  port: number;
  revoke(fingerprint: string): void;
  reload(tls: RunnerTls): Promise<void>;
  stop(): Promise<void>;
};

export const RUNNER_IDENTITY_REJECTED = "Runner identity is revoked or expired.";
export const RUNNER_REVOKED_FENCED = "Runner is revoked; its work is fenced.";

class RunnerAuthorizationError extends Error {
  override readonly name = "RunnerAuthorizationError";
}

class RunnerRevokedError extends RunnerAuthorizationError {}

export type RunnerRequestLabels = { route: string; method: string; status_class: string };

function runnerRouteName(path: string): string {
  const parts = path.split("/");
  if (parts[0] !== "" || parts[1] !== "v1" || !parts[2]) return "other";
  if (isGitReadPath(path)) {
    const step = ["/info/refs", "/git-upload-pack"].find((end) => path.endsWith(end)) ?? "/other";
    return `/v1/${parts[2]}/:id/git${step}`;
  }
  return parts
    .slice(0, 6)
    .map((part, index) => (index === 3 || (index === 4 && parts[2] === "skills") ? ":id" : part))
    .join("/");
}

export async function startRunnerListener<Runner>(options: {
  tls: RunnerTls;
  hostname?: string;
  port?: number;
  authorize(peer: RunnerPeer): Runner | false | Promise<Runner | false>;
  parseCertificate?: (raw: Buffer) => X509Certificate;
  revoked?(peer: RunnerPeer): boolean | Promise<boolean>;
  fetch(request: Request, peer: RunnerPeer, runner: Runner): Promise<Response>;
  now?: () => number;
  log?: (line: string) => void;
  takeLogDetail?: (response: Response) => string;
  observe?: (labels: RunnerRequestLabels, elapsedMs: number) => void;
  idleMs?: { request: number; gitRead: number };
}): Promise<RunnerListener> {
  const idleMs = options.idleMs ?? { request: 45_000, gitRead: 10 * 60_000 };
  const now = options.now ?? Date.now;
  const log = options.log ?? console.warn;
  const parseCertificate = options.parseCertificate ?? ((raw: Buffer) => new X509Certificate(raw));
  const connections = new Map<TLSSocket, RunnerPeer | null>();
  const missingCertificateUntil = new Map<string, number>();
  const revoked = new Set<string>();
  const pending = new Set<Promise<void>>();
  let stopped = false;
  let lifecycle = Promise.resolve();
  function logMissingCertificate(socket: TLSSocket) {
    const address = socket.remoteAddress ?? "unknown";
    const time = now();
    for (const [remote, until] of missingCertificateUntil) {
      if (until > time) break;
      missingCertificateUntil.delete(remote);
    }
    if ((missingCertificateUntil.get(address) ?? -Infinity) > time) return;
    missingCertificateUntil.delete(address);
    missingCertificateUntil.set(address, time + 10 * 60_000);
    journal(`Runner TLS connection refused from ${address}: client certificate is missing`);
  }
  function createServer(tls: RunnerTls) {
    createSecureContext(tls);
    const server = createSecureServer({
      ...tls,
      requestCert: true,
      rejectUnauthorized: true,
      allowHTTP1: true,
      // Why: Bun ignores `ALPNProtocols` here and picks HTTP/2, which a plain Git asks for.
      ALPNCallback: ({ protocols }) => (protocols.includes("http/1.1") ? "http/1.1" : undefined),
      minVersion: "TLSv1.3",
    });
    server.on("connection", (socket) => {
      connections.set(socket as TLSSocket, null);
      socket.setTimeout(idleMs.request, () => socket.destroy());
      socket.on("error", () => {});
      socket.once("close", () => connections.delete(socket as TLSSocket));
    });
    server.on("secureConnection", (socket: TLSSocket) => {
      try {
        const raw = socket.getPeerCertificate()?.raw;
        if (!raw) {
          logMissingCertificate(socket);
          socket.destroy();
          return;
        }
        const peer = readPeer(socket, raw, now(), parseCertificate);
        connections.set(socket, peer);
        socket.once("close", () => connections.delete(socket));
        if (revoked.has(peer.fingerprint))
          void isRevoked(peer).then((still) => {
            if (!still) socket.destroy();
          });
      } catch (caughtError1) {
        journalCaught(caughtError1, "listener.createServer.readPeer", null);
        socket.destroy();
      }
    });
    server.on("tlsClientError", (error, socket) => {
      if ("code" in error && error.code === "ERR_SSL_PEER_DID_NOT_RETURN_A_CERTIFICATE")
        logMissingCertificate(socket);
    });
    server.on("request", (request, response) => {
      const operation = handle(request, response).finally(() => pending.delete(operation));
      pending.add(operation);
    });
    return server;
  }
  async function isRevoked(peer: RunnerPeer): Promise<boolean> {
    try {
      return (await options.revoked?.(peer)) === true;
    } catch (error) {
      journalCaught(error, "listener.isRevoked", null);
      return false;
    }
  }
  async function refused(peer: RunnerPeer): Promise<never> {
    if (await isRevoked(peer)) throw new RunnerRevokedError("Runner is revoked");
    throw new RunnerAuthorizationError("Runner authorization expired");
  }
  function checkExpiry(peer: RunnerPeer) {
    if (peer.notAfter <= now()) throw new RunnerAuthorizationError("Runner certificate expired");
  }
  async function handle(request: Http2ServerRequest, response: Http2ServerResponse) {
    const started = now();
    const abort = new AbortController();
    let cancelBody: (() => Promise<void>) | null = null;
    let logDetail = "";
    let endGitRead: (() => void) | null = null;
    response.once("close", () => {
      if (!response.writableEnded) {
        abort.abort();
        void cancelBody?.().catch((caughtError2) => {
          journalCaught(caughtError2, "listener.handle.cancelBody", null);
        });
      }
    });
    try {
      if (stopped) return reject(response, 503);
      if (request.httpVersion !== "1.1") return reject(response, 505);
      const peer = connections.get(request.socket as TLSSocket);
      if (!peer) throw new RunnerAuthorizationError("Runner TLS identity is missing");
      checkExpiry(peer);
      const runner = revoked.has(peer.fingerprint) ? false : await options.authorize(peer);
      if (runner === false) return await refused(peer);
      const url = new URL(request.url, "https://paws-runner.invalid");
      if (url.origin !== "https://paws-runner.invalid") return reject(response, 400);
      const limit = bodyLimit(request.method, url.pathname);
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of request) {
        const data = Buffer.from(chunk);
        size += data.byteLength;
        if (size > limit) return reject(response, 413);
        chunks.push(data);
      }
      abort.signal.throwIfAborted();
      checkExpiry(peer);
      if (revoked.has(peer.fingerprint)) return await refused(peer);
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) {
        if (typeof value === "string" && !name.startsWith(":")) headers.set(name, value);
      }
      // Why: A host can stay silent for minutes while it packs a big repository or answers a read.
      const { socket } = request;
      if (isGitReadPath(url.pathname) || isCodeHostReadPath(url.pathname)) {
        socket.setTimeout(idleMs.gitRead);
        endGitRead = () => socket.setTimeout(idleMs.request);
      }
      const input = new Request(url.href, {
        method: request.method,
        headers,
        signal: abort.signal,
        ...(size > 0 ? { body: new Uint8Array(Buffer.concat(chunks)) } : {}),
      });
      const result = await options.fetch(input, peer, runner);
      const reader = result.body?.getReader();
      if (reader) cancelBody = () => reader.cancel();
      abort.signal.throwIfAborted();
      checkExpiry(peer);
      if (revoked.has(peer.fingerprint)) return await refused(peer);
      logDetail = options.takeLogDetail?.(result) ?? "";
      response.writeHead(result.status, Object.fromEntries(result.headers));
      if (reader) {
        while (true) {
          const chunk = await reader.read();
          abort.signal.throwIfAborted();
          if (chunk.done) break;
          checkExpiry(peer);
          if (!response.write(chunk.value)) await once(response, "drain", { signal: abort.signal });
        }
        reader.releaseLock();
        cancelBody = null;
      }
      response.end();
    } catch (caughtError3) {
      journalCaught(caughtError3, "listener.handle.reject", null);
      abort.abort();
      void cancelBody?.().catch((caughtError4) => {
        journalCaught(caughtError4, "listener.handle.cancelBody", null);
      });
      if (response.headersSent || response.destroyed) response.destroy();
      else if (caughtError3 instanceof RunnerRevokedError)
        refuse(response, { error: RUNNER_REVOKED_FENCED, code: "fenced" });
      else if (caughtError3 instanceof RunnerAuthorizationError)
        refuse(response, { error: RUNNER_IDENTITY_REJECTED });
      else reject(response, 503);
    } finally {
      endGitRead?.();
      const elapsed = now() - started;
      options.observe?.(
        {
          route: runnerRouteName(request.url.split("?", 1)[0]!),
          method: request.method,
          status_class: `${Math.floor(response.statusCode / 100)}xx`,
        },
        elapsed,
      );
      if (response.statusCode >= 500 || response.statusCode === 403 || elapsed >= 5_000)
        log(
          `Runner request ${request.method} ${request.url.split("?", 1)[0]} answered ${response.statusCode} in ${elapsed} ms${logDetail}`,
        );
    }
  }
  const server = createServer(options.tls);
  async function listen(port: number) {
    await new Promise<void>((resolve, fail) => {
      server.once("error", fail);
      server.listen(port, options.hostname ?? "127.0.0.1", () => {
        server.off("error", fail);
        resolve();
      });
    });
  }
  await listen(options.port ?? 0);
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("Runner TLS listener did not start");
  async function closeServer() {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    for (const socket of connections.keys()) socket.destroy();
    await Promise.all([closed, ...pending]);
  }
  return {
    port: address.port,
    revoke(fingerprint) {
      revoked.add(fingerprint);
      for (const [socket, peer] of connections)
        if (peer?.fingerprint === fingerprint) socket.destroy();
    },
    async reload(tls) {
      if (stopped) throw new Error("Runner listener is stopped");
      const operation = lifecycle.then(async () => {
        if (stopped) return;
        createSecureContext({ ...tls, minVersion: "TLSv1.3" });
        server.setSecureContext({
          key: tls.key,
          cert: tls.cert,
          ca: tls.ca,
          minVersion: "TLSv1.3",
        });
      });
      lifecycle = operation.catch((caughtError5) => {
        journalCaught(caughtError5, "listener.reload", null);
      });
      await operation;
    },
    async stop() {
      stopped = true;
      for (const socket of connections.keys()) socket.destroy();
      await lifecycle;
      await closeServer();
    },
  };
}

function bodyLimit(method: string | undefined, path: string): number {
  if (method === "POST" && path === "/v1/events")
    return 6 * CLOSEOUT_LIVE_OUTPUT_MAX_BYTES + 32_768;
  if (method === "POST" && path === "/v1/agent-credentials") return 1_310_720;
  if (method === "POST" && /^\/v1\/repository-commands\/[^/]+\/result$/.test(path))
    return 1_200_000;
  if (method === "POST" && isGitReadPath(path)) return GIT_READ_BODY_LIMIT;
  if (isCodeHostReadPath(path)) return CODE_HOST_READ_BODY_LIMIT;
  return 1_048_576;
}

function readPeer(
  socket: TLSSocket,
  raw: Buffer,
  now: number,
  parseCertificate: (raw: Buffer) => X509Certificate,
): RunnerPeer {
  if (!socket.authorized) throw new Error("Runner TLS peer is not verified");
  const certificate = parseCertificate(raw);
  const notAfter = Date.parse(certificate.validTo);
  if (
    certificate.ca ||
    Date.parse(certificate.validFrom) > now ||
    notAfter <= now ||
    !certificate.keyUsage?.includes("1.3.6.1.5.5.7.3.2")
  )
    throw new Error("Runner TLS identity is invalid");
  return { fingerprint: certificate.fingerprint256, serial: certificate.serialNumber, notAfter };
}

function refuse(response: Http2ServerResponse, body: { error: string; code?: string }): void {
  response.writeHead(403, {
    "cache-control": "no-store",
    connection: "close",
    "content-type": "application/json",
  });
  response.end(JSON.stringify(body), () => response.destroy());
}

function reject(response: Http2ServerResponse, status: number): void {
  response.writeHead(status, { "cache-control": "no-store", connection: "close" });
  response.end(() => response.destroy());
}
