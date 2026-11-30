import { journalCaught } from "../journal";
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
const STREAM_READ_AHEAD_BYTES = 1_048_576;

/** The peer is not, or no longer, an authorized runner. Only this is answered with 403. */
class RunnerAuthorizationError extends Error {
  override readonly name = "RunnerAuthorizationError";
}

class RunnerRevokedError extends RunnerAuthorizationError {}

export type RunnerRequestLabels = { route: string; method: string; status_class: string };

function runnerRouteName(path: string): string {
  const parts = path.split("/");
  if (parts[0] !== "" || parts[1] !== "v1" || !parts[2]) return "other";
  return parts
    .slice(0, 6)
    .map((part, index) => (index === 3 || (index === 4 && parts[2] === "skills") ? ":id" : part))
    .join("/");
}

export async function startRunnerListener(options: {
  tls: RunnerTls;
  hostname?: string;
  port?: number;
  authorize(peer: RunnerPeer): boolean | Promise<boolean>;
  revoked?(peer: RunnerPeer): boolean | Promise<boolean>;
  fetch(request: Request, peer: RunnerPeer): Promise<Response>;
  now?: () => number;
  log?: (line: string) => void;
  /** Extra text for the log line of a logged response. */
  takeLogDetail?: (response: Response) => string;
  observe?: (labels: RunnerRequestLabels, elapsedMs: number) => void;
}): Promise<RunnerListener> {
  const now = options.now ?? Date.now;
  const log = options.log ?? console.warn;
  const connections = new Map<TLSSocket, string | null>();
  const revoked = new Set<string>();
  const pending = new Set<Promise<void>>();
  let stopped = false;
  let lifecycle = Promise.resolve();
  function createServer(tls: RunnerTls) {
    createSecureContext(tls);
    const server = createSecureServer({
      ...tls,
      requestCert: true,
      rejectUnauthorized: true,
      allowHTTP1: true,
      ALPNProtocols: ["http/1.1"],
      minVersion: "TLSv1.3",
    });
    server.on("connection", (socket) => {
      connections.set(socket as TLSSocket, null);
      socket.setTimeout(45_000, () => socket.destroy());
      socket.on("error", () => {});
      socket.once("close", () => connections.delete(socket as TLSSocket));
    });
    server.on("secureConnection", (socket: TLSSocket) => {
      try {
        const peer = readPeer(socket, now());
        connections.set(socket, peer.fingerprint);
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
    server.on("tlsClientError", () => {});
    server.on("request", (request, response) => {
      const operation = handle(request, response).finally(() => pending.delete(operation));
      pending.add(operation);
    });
    return server;
  }
  /** A failing authorization check (a busy database) throws as itself, so it answers 503. */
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
  async function authorize(socket: TLSSocket): Promise<RunnerPeer> {
    const peer = authorizedPeer(socket, now());
    if (revoked.has(peer.fingerprint) || !(await options.authorize(peer))) await refused(peer);
    authorizedPeer(socket, now());
    if (revoked.has(peer.fingerprint)) await refused(peer);
    return peer;
  }
  async function handle(request: Http2ServerRequest, response: Http2ServerResponse) {
    const started = now();
    const abort = new AbortController();
    let cancelBody: (() => Promise<void>) | null = null;
    let logDetail = "";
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
      const peer = await authorize(request.socket as TLSSocket);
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
      await authorize(request.socket as TLSSocket);
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) {
        if (typeof value === "string" && !name.startsWith(":")) headers.set(name, value);
      }
      const input = new Request(url.href, {
        method: request.method,
        headers,
        signal: abort.signal,
        ...(size > 0 ? { body: new Uint8Array(Buffer.concat(chunks)) } : {}),
      });
      const result = await options.fetch(input, peer);
      const reader = result.body?.getReader();
      if (reader) cancelBody = () => reader.cancel();
      abort.signal.throwIfAborted();
      await authorize(request.socket as TLSSocket);
      logDetail = options.takeLogDetail?.(result) ?? "";
      response.writeHead(result.status, Object.fromEntries(result.headers));
      if (reader) {
        const readNext = () => {
          const read = reader.read();
          void read.catch((caughtError) =>
            journalCaught(caughtError, "listener.handle.read", null),
          );
          return read;
        };
        let next: ReturnType<typeof reader.read> | null = readNext();
        let batch: Uint8Array[] = [];
        while (true) {
          abort.signal.throwIfAborted();
          if (batch.length === 0) {
            if (!next) break;
            const chunk = await next;
            if (chunk.done) break;
            batch.push(chunk.value);
            next = readNext();
          }
          const checked = authorize(request.socket as TLSSocket).then(() => null);
          const ahead: Uint8Array[] = [];
          let aheadBytes = batch.reduce((bytes, value) => bytes + value.byteLength, 0);
          while (next && aheadBytes < STREAM_READ_AHEAD_BYTES) {
            const chunk = await Promise.race([next, checked]);
            if (chunk === null) break;
            if (chunk.done) next = null;
            else {
              ahead.push(chunk.value);
              aheadBytes += chunk.value.byteLength;
              next = readNext();
            }
          }
          await checked;
          abort.signal.throwIfAborted();
          let written = 0;
          while (written < batch.length)
            if (!response.write(batch[written++]!)) {
              await once(response, "drain", { signal: abort.signal });
              break;
            }
          batch = [...batch.slice(written), ...ahead];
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
  let server = createServer(options.tls);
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
      for (const [socket, identity] of connections) if (identity === fingerprint) socket.destroy();
    },
    async reload(tls) {
      if (stopped) throw new Error("Runner listener is stopped");
      const operation = lifecycle.then(async () => {
        if (stopped) return;
        const replacement = createServer(tls);
        await closeServer();
        if (stopped) return;
        server = replacement;
        await listen(address.port);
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
  if (method === "POST" && path === "/v1/agent-credentials") return 1_310_720;
  if (method === "POST" && /^\/v1\/repository-commands\/[^/]+\/result$/.test(path))
    return 1_200_000;
  return 1_048_576;
}

function readPeer(socket: TLSSocket, now: number): RunnerPeer {
  if (!socket.authorized) throw new Error("Runner TLS peer is not verified");
  const raw = socket.getPeerCertificate().raw;
  if (!raw) throw new Error("Runner TLS certificate is missing");
  const certificate = new X509Certificate(raw);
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

function authorizedPeer(socket: TLSSocket, now: number): RunnerPeer {
  try {
    return readPeer(socket, now);
  } catch (error) {
    throw new RunnerAuthorizationError(
      error instanceof Error ? error.message : "Runner TLS identity is invalid",
      { cause: error },
    );
  }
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
