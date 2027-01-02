import { expect, test } from "bun:test";
import { createSecureServer } from "node:http2";
import { Agent, request } from "node:https";
import type { TLSSocket } from "node:tls";
import { RunnerRequestError, RunnerTransportError } from "../src/runner-daemon";
import { requestBytes, requestJson, requestStream } from "../src/runner-daemon/transport";
import { RUNNER_TOKEN_HEADER } from "../src/runner-protocol";
import { SERVER_TLS } from "./fixtures/server-tls";
import { runnerToken, runnerTokenHash, serveRunners } from "./runner-address";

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
        path: "/v1/stream",
        ca: SERVER_TLS.cert,
        headers: { [RUNNER_TOKEN_HEADER]: runnerToken() },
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

test("a streamed runner request looks up the runner once, also on a reused connection", async () => {
  let lookups = 0;
  const runner = { id: "runner" };
  const lookup = new Map([[runnerTokenHash(), runner]]);
  const address = await serveRunners({
    async authorize(tokenHash) {
      lookups++;
      return lookup.get(tokenHash) ?? null;
    },
    async route(_input, authenticatedRunner) {
      expect(authenticatedRunner).toBe(runner);
      return new Response(chunks(40));
    },
  });
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  try {
    for (const requestCount of [1, 2]) {
      expect(await download(address.port, agent)).toEqual({
        status: 200,
        bytes: 40 * 1024,
        cut: false,
      });
      expect(lookups).toBe(requestCount);
    }
    lookup.clear();
    expect((await download(address.port, agent)).status).toBe(403);
    expect(lookups).toBe(3);
  } finally {
    agent.destroy();
    await address.stop();
  }
});

test("runner daemon requests send the token over one kept TLS connection", async () => {
  let handshakes = 0;
  const tls = createSecureServer(
    { ...SERVER_TLS, allowHTTP1: true, ALPNProtocols: ["http/1.1"], minVersion: "TLSv1.3" },
    (req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ token: req.headers[RUNNER_TOKEN_HEADER] }));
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
  const call = (method: "GET" | "POST" = "GET") => ({
    origin: `https://localhost:${address.port}`,
    path: "/v1/commands",
    method,
    ...(method === "POST" ? { body: { at: 1 } } : {}),
    serverCa: SERVER_TLS.cert,
    token: runnerToken(),
  });
  try {
    for (const method of ["GET", "POST", "GET"] as const)
      expect(await requestJson(call(method))).toEqual({ token: runnerToken() });
    await requestBytes(call(), "application/json", 1024);
    await requestStream(call(), "application/json", 1024, () => {}, 5_000);
    expect(handshakes).toBe(1);
  } finally {
    const closed = new Promise<void>((resolve) => tls.close(() => resolve()));
    for (const socket of sockets) socket.destroy();
    await closed;
  }
});

test("a daemon request after the address drops its pooled connection opens a fresh one", async () => {
  let served = 0;
  const address = await serveRunners({
    authorize: async () => ({ id: "runner" }),
    async route() {
      served++;
      return Response.json({ served });
    },
  });
  const call = {
    origin: address.origin,
    path: "/v1/health",
    method: "POST" as const,
    body: {},
    serverCa: SERVER_TLS.cert,
    token: runnerToken(),
  };
  try {
    expect(await requestJson(call)).toEqual({ served: 1 });
    await address.reload(SERVER_TLS);
    expect(await requestJson(call)).toEqual({ served: 2 });
    expect(await requestBytes(call, "application/json", 1024)).toBeInstanceOf(Buffer);
  } finally {
    await address.stop();
  }
});

test("only a refusal from Paws itself is final, and a request too large for the proxy is too", async () => {
  let status = 404;
  const address = await serveRunners({
    authorize: async (hash) => (hash === runnerTokenHash() ? { id: "runner" } : null),
    route: async () => new Response(null, { status }),
  });
  const proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: SERVER_TLS,
    fetch: () => Response.json({ error: "Runner work is fenced.", code: "fenced" }, { status }),
  });
  const ask = async (origin: string, letter = "a") => {
    const call = {
      origin,
      path: "/v1/commands",
      method: "GET" as const,
      serverCa: SERVER_TLS.cert,
      token: runnerToken(letter),
    };
    const failed = (error: unknown) => error;
    return [
      await requestJson(call).catch(failed),
      await requestStream(call, "application/json", 1024, () => {}, 5_000).catch(failed),
    ];
  };
  const behindProxy = `https://localhost:${proxy.port}`;
  const refusals = (error: unknown) => (error as RunnerRequestError).status;
  try {
    for (status of [401, 403, 404, 409]) {
      expect((await ask(address.origin)).map(refusals)).toEqual([status, status]);
      for (const error of await ask(behindProxy)) {
        expect(error).toBeInstanceOf(RunnerTransportError);
        expect((error as RunnerTransportError).code).toBe(`HTTP_${status}`);
      }
    }
    expect((await ask(address.origin, "b")).map(refusals)).toEqual([403, 403]);
    status = 413;
    expect((await ask(behindProxy)).map(refusals)).toEqual([413, 413]);
  } finally {
    await proxy.stop(true);
    await address.stop();
  }
});
