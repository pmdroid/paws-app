import { afterEach, expect, test } from "bun:test";
import { Agent, request } from "node:https";
import type { Socket } from "node:net";
import { setJournalSink } from "../src/journal";
import { RUNNER_REVOKED_FENCED, RUNNER_TOKEN_HEADER } from "../src/runner-protocol";
import { SERVER_TLS } from "./fixtures/server-tls";
import { runnerToken, runnerTokenHash, serveRunners } from "./runner-address";
import { waitFor } from "./wait-for";

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

const encoder = new TextEncoder();
type Call = {
  token?: string | null;
  headers?: Record<string, string>;
  path?: string;
  method?: string;
  body?: Buffer;
  agent?: Agent;
};

async function api() {
  const p = {
    active: new Map([
      [runnerTokenHash("a"), { id: "runner-a" }],
      [runnerTokenHash("b"), { id: "runner-b" }],
    ]),
    lookups: [] as string[],
    routed: [] as { path: string; runner: string; headers: Record<string, string> }[],
    logged: [] as string[],
    observed: [] as string[],
    cancelled: [] as string[],
    offset: 0,
    fail: false,
  };
  const address = await serveRunners({
    now: () => Date.now() + p.offset,
    log: (line) => p.logged.push(line),
    observe: (labels) => p.observed.push(`${labels.method} ${labels.route} ${labels.status_class}`),
    async authorize(tokenHash) {
      p.lookups.push(tokenHash);
      if (p.fail) throw new Error(`database is locked for ${tokenHash}`);
      return p.active.get(tokenHash) ?? null;
    },
    connectable: async (ids) =>
      new Set(ids.filter((id) => [...p.active.values()].some((runner) => runner.id === id))),
    checkMs: 20,
    async route(input, runner) {
      const path = new URL(input.url).pathname;
      p.routed.push({ path, runner: runner.id, headers: Object.fromEntries(input.headers) });
      if (path === "/v1/unavailable") return new Response(null, { status: 503 });
      if (path === "/v1/throws") throw new Error("database is locked");
      if (path === "/v1/slow") p.offset += 6_000;
      if (path === "/v1/never")
        return new Promise<Response>((_, reject) =>
          input.signal.addEventListener("abort", () => {
            p.cancelled.push(runner.id);
            reject(input.signal.reason);
          }),
        );
      if (path === "/v1/stream")
        return new Response(
          new ReadableStream({
            start: (controller) => controller.enqueue(encoder.encode("assigned command")),
            cancel: () => void p.cancelled.push(runner.id),
          }),
        );
      return Response.json({ runner: runner.id });
    },
  });
  stops.push(() => address.stop());
  const sockets: Socket[] = [];
  const call = ({ token = runnerToken("a"), ...options }: Call = {}) =>
    new Promise<{ status: number; body: string; cut: boolean }>((resolve, reject) => {
      const req = request(
        {
          hostname: "localhost",
          port: address.port,
          path: options.path ?? "/v1/commands",
          method: options.method ?? (options.body ? "POST" : "GET"),
          ca: SERVER_TLS.cert,
          headers: {
            ...(token === null ? {} : { [RUNNER_TOKEN_HEADER]: token }),
            ...options.headers,
          },
          agent: options.agent ?? false,
        },
        (response) => {
          let body = "";
          const done = (cut: boolean) => resolve({ status: response.statusCode ?? 0, body, cut });
          response.on("data", (data) => (body += data));
          response.on("end", () => done(false));
          response.on("error", () => done(true));
        },
      );
      req.on("socket", (socket) => sockets.push(socket));
      req.on("error", reject);
      req.end(options.body);
    });
  return { p, address, call, sockets };
}

test("the token alone names the runner, whatever else the request claims", async () => {
  const { p, call } = await api();
  const answer = await call({
    token: runnerToken("b"),
    headers: {
      "x-runner-id": "runner-a",
      cookie: "paws_session=forged",
      authorization: "Bearer x",
    },
  });
  expect(answer).toMatchObject({ status: 200, body: JSON.stringify({ runner: "runner-b" }) });
  expect(p.routed[0]!.headers).not.toHaveProperty(RUNNER_TOKEN_HEADER);
  expect(p.routed[0]!.headers).not.toHaveProperty("cookie");
  expect(p.lookups).toEqual([runnerTokenHash("b")]);
});

test("a missing, malformed or unknown token is refused, malformed ones before any lookup", async () => {
  const { p, call } = await api();
  for (const token of [null, "", "short", "a".repeat(42), "a".repeat(44), `${"a".repeat(42)}!`])
    expect((await call({ token })).status).toBe(403);
  const session = {
    cookie: `paws_session=${runnerToken("a")}`,
    authorization: `Bearer ${runnerToken("a")}`,
  };
  expect((await call({ token: null, headers: session })).status).toBe(403);
  expect(p.lookups).toEqual([]);
  expect((await call({ token: runnerToken("z") })).status).toBe(403);
  expect(p.lookups).toEqual([runnerTokenHash("z")]);
  expect(p.routed).toEqual([]);
});

test("failed and slow requests are logged by path and status, never with a token", async () => {
  const { p, call } = await api();
  const journal: string[] = [];
  const restore = setJournalSink((line) => journal.push(line));
  try {
    expect((await call()).status).toBe(200);
    expect(p.logged).toEqual([]);
    expect((await call({ path: "/v1/unavailable" })).status).toBe(503);
    expect((await call({ path: "/v1/slow" })).status).toBe(200);
    expect((await call({ path: "/v1/throws" })).status).toBe(503);
    p.fail = true;
    expect((await call()).status).toBe(503);
    p.fail = false;
    expect((await call({ token: runnerToken("z") })).status).toBe(403);
    expect((await call({ token: runnerToken("z") })).status).toBe(403);
  } finally {
    restore();
  }
  expect(p.logged).toEqual([
    expect.stringMatching(/GET \/v1\/unavailable answered 503 in \d+ ms/),
    expect.stringMatching(/GET \/v1\/slow answered 200 in 6\d{3} ms/),
    expect.stringMatching(/GET \/v1\/throws answered 503 in/),
    expect.stringMatching(/GET \/v1\/commands answered 503 in/),
  ]);
  for (const letter of ["a", "z"])
    expect([...p.logged, ...journal].join("\n")).not.toContain(runnerToken(letter));
  expect(p.observed.at(-1)).toBe("other other 4xx");
  p.offset += 61_000;
  await call({ token: runnerToken("z") });
  expect(p.logged.at(-1)).toMatch(/GET \/v1\/commands answered 403/);
});

test("revoking a runner ends its open requests at once and leaves others alone", async () => {
  const { p, address, call } = await api();
  const waiting = call({ path: "/v1/never" });
  const other = call({ path: "/v1/never", token: runnerToken("b") });
  await waitFor(() => p.routed.length === 2);
  p.active.delete(runnerTokenHash("a"));
  address.disconnect("runner-a");
  const ended = await waiting;
  expect(ended.status).toBe(403);
  expect(JSON.parse(ended.body)).toEqual({ error: RUNNER_REVOKED_FENCED, code: "fenced" });
  expect(p.cancelled).toEqual(["runner-a"]);
  expect((await call()).status).toBe(403);
  p.active.delete(runnerTokenHash("b"));
  expect((await other).status).toBe(403);
  expect(p.cancelled).toEqual(["runner-a", "runner-b"]);
});

test("a stalled response stream is cut when its runner may no longer connect", async () => {
  const { p, address } = await api();
  const cut = new Promise<void>((resolve, reject) => {
    const req = request(
      {
        hostname: "localhost",
        port: address.port,
        path: "/v1/stream",
        ca: SERVER_TLS.cert,
        headers: { [RUNNER_TOKEN_HEADER]: runnerToken("a") },
        agent: false,
      },
      (response) => {
        response.once("data", () => p.active.delete(runnerTokenHash("a")));
        response.on("error", () => resolve());
        response.on("end", () => reject(new Error("The stream ended as if it were complete")));
      },
    );
    req.on("error", () => resolve());
    req.end();
  });
  await cut;
  await waitFor(() => p.cancelled.length === 1);
});

test("a request body over its route's limit never reaches the route", async () => {
  const { p, call } = await api();
  for (const [path, limit] of [
    ["/v1/other", 1024 * 1024],
    ["/v1/agent-credentials", 1_310_720],
    ["/v1/repository-commands/command/result", 1_200_000],
  ] as const) {
    const fits = p.routed.length + 1;
    expect((await call({ path, body: Buffer.alloc(limit) })).status).toBe(200);
    expect((await call({ path, body: Buffer.alloc(limit + 1) })).status).toBe(413);
    const chunked = {
      path,
      body: Buffer.alloc(limit + 1),
      headers: { "transfer-encoding": "chunked" },
    };
    expect((await call(chunked)).status).toBe(413);
    expect(p.routed).toHaveLength(fits);
  }
});

test("a refused request closes its connection, and the next one is served", async () => {
  const { p, call, sockets } = await api();
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  stops.push(async () => agent.destroy());
  const body = Buffer.from("ignored request body");
  expect((await call({ token: runnerToken("z"), body, agent })).status).toBe(403);
  await waitFor(() => sockets[0]!.destroyed);
  expect((await call({ body, agent })).status).toBe(200);
  expect(p.routed).toHaveLength(1);
});

test("new certificate files keep the token check, and bad ones keep the old listener", async () => {
  const { address, call } = await api();
  await expect(address.reload({ key: "invalid", cert: SERVER_TLS.cert })).rejects.toThrow();
  expect((await call()).status).toBe(200);
  await Promise.all([address.reload(SERVER_TLS), address.reload(SERVER_TLS)]);
  expect((await call()).status).toBe(200);
  expect((await call({ token: null })).status).toBe(403);
});

test("stopping ends open requests and leaves nothing listening", async () => {
  const { p, address, call } = await api();
  const waiting = call({ path: "/v1/never" }).catch(() => ({ status: 0 }));
  await waitFor(() => p.routed.length === 1);
  await address.stop();
  expect([0, 503]).toContain((await waiting).status);
  await expect(call()).rejects.toThrow();
});
