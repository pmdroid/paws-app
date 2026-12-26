import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { Agent, request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import type { GitAccess, HostAnswer } from "../src/core";
import type { Db } from "../src/db";
import { createGitProxyHttp } from "../src/git-proxy";
import { redact, runGitHubGit } from "../src/git";
import { setJournalSink } from "../src/journal";
import { createGitRelay } from "../src/runner-daemon";
import { HelperFencedError } from "../src/runner-helpers";
import {
  createRunnerKey,
  initializeRunnerAuthority,
  startRunnerListener,
  type RunnerRequestLabels,
} from "../src/runner-identity";
import {
  GIT_READ_BODY_LIMIT,
  type GitReadTarget,
  type RunnerCommand,
} from "../src/runner-protocol";
import { RunnerWorkFencedError } from "../src/runner-work";
import { serverIdentity } from "./local/runner-daemon";
import { waitFor } from "./wait-for";
import { repositorySourceFor } from "../src/local-repositories";

const TOKEN = "host-token-0123456789";
const SIGN_IN = `Basic ${Buffer.from(`paws:${TOKEN}`).toString("base64")}`;
const GRANT = "g".repeat(43);
const BLOBS = 30_000;
const REFS = "info/refs?service=git-upload-pack";
const ASK = "application/x-git-upload-pack-request";
const own = "/v1/runs/run/git/1/fixture%2Fapp";

const cleanup: (() => unknown)[] = [];
let root = "";
let ca = "";
let caPath = "";
let server = { key: "", cert: "" };
let client = { certPath: "", keyPath: "" };
let env: Record<string, string> = {};
const journal: string[] = [];

async function git(args: string[], options: { cwd?: string; stdin?: Blob } = {}) {
  const child = Bun.spawn(["git", ...args], {
    cwd: options.cwd ?? root,
    env,
    stdin: options.stdin ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { out: out.trim(), err, code };
}

async function ok(args: string[], options?: { cwd?: string; stdin?: Blob }) {
  const { out, err, code } = await git(args, options);
  if (code !== 0) throw new Error(`git ${args[0]} ended with ${code}: ${err}`);
  return out;
}

const remote = (name: string) => join(root, "host", `${name}.git`);

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "paws-git-proxy-"));
  env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
  cleanup.push(setJournalSink((line) => journal.push(line)));
  const authority = await initializeRunnerAuthority(join(root, "issuer"));
  const key = await createRunnerKey(join(root, "client"));
  const certPath = join(root, "client.pem");
  writeFileSync(certPath, (await authority.issue(key.csr)).pem);
  client = { certPath, keyPath: key.keyPath };
  server = await serverIdentity(join(root, "server"));
  caPath = join(root, "server-ca.pem");
  writeFileSync(caPath, server.cert);
  ca = authority.certificate;
  for (const name of ["app", "library"]) {
    await ok(["init", "-q", "--bare", "-b", "main", remote(name)]);
    await ok(["-C", remote(name), "config", "uploadpack.allowFilter", "true"]);
  }
  const importFiles = (name: string, count: number) => {
    const blob = (index: number) => `${name} file ${index}\n`;
    const files = Array.from({ length: count }, (_, index) => {
      const text = blob(index);
      return `M 100644 inline d${index % 100}/f${index}\ndata ${text.length}\n${text}`;
    });
    const commit = `commit refs/heads/main\ncommitter A <a@example.invalid> 1 +0000\ndata 1\nx\n`;
    const stdin = new Blob([commit, ...files, "\ndone\n"]);
    return ok(["-C", remote(name), "fast-import", "--quiet", "--done"], { stdin });
  };
  await Promise.all([importFiles("app", BLOBS), importFiles("library", 3)]);
}, 60_000);

afterAll(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
  rmSync(root, { recursive: true, force: true });
});

type Asked = { path: string; authorization: string | null; version: string | null; bytes: number };

// Why: Git's own server program, so the clones here speak the real protocol.
function gitHost(before?: (request: Request) => Response | Promise<Response> | null) {
  const asked: Asked[] = [];
  const host = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    async fetch(from) {
      const url = new URL(from.url);
      const body = await from.arrayBuffer();
      asked.push({
        path: url.pathname + url.search,
        authorization: from.headers.get("authorization"),
        version: from.headers.get("git-protocol"),
        bytes: body.byteLength,
      });
      const early = await before?.(from);
      if (early) return early;
      if (from.headers.get("authorization") !== SIGN_IN) return new Response(null, { status: 401 });
      const backend = Bun.spawn(["git", "http-backend"], {
        env: {
          ...env,
          GIT_PROJECT_ROOT: join(root, "host"),
          GIT_HTTP_EXPORT_ALL: "1",
          PATH_INFO: url.pathname,
          QUERY_STRING: url.search.slice(1),
          REQUEST_METHOD: from.method,
          CONTENT_TYPE: from.headers.get("content-type") ?? "",
          HTTP_CONTENT_ENCODING: from.headers.get("content-encoding") ?? "",
          GIT_PROTOCOL: from.headers.get("git-protocol") ?? "",
        },
        stdin: new Blob([body]),
        stdout: "pipe",
        stderr: "ignore",
      });
      const answer = Buffer.from(await new Response(backend.stdout).arrayBuffer());
      const end = answer.indexOf("\r\n\r\n");
      const headers = answer
        .subarray(0, end)
        .toString()
        .split("\r\n")
        .map((line) => line.split(": ", 2) as [string, string]);
      return new Response(answer.subarray(end + 4), { headers });
    },
  });
  cleanup.push(() => host.stop(true));
  return {
    asked,
    port: host.port!,
    url: (name: string) => `http://127.0.0.1:${host.port}/${name}.git`,
  };
}

type State = { ended?: boolean; access?: () => HostAnswer<GitAccess>; onAccess?: () => void };

const FOLDER = "local:01MAS1AN6PFM13C1SRYKEESW02";
const folderCopy = () => join(root, "copy.git");
const repositoryOf = (name: string) => ({ id: name === "folder" ? FOLDER : `fixture/${name}` });

async function paws(options: {
  url: (name: string) => string;
  state?: State;
  hostAnswerMs?: number;
  idleMs?: { request: number; gitRead: number };
}) {
  const state = options.state ?? {};
  const observed: RunnerRequestLabels[] = [];
  const proxy = createGitProxyHttp({
    store: null as unknown as Db,
    work: {
      async authorizeAsync({ runId, generation, runnerId, token }) {
        if (runnerId !== "runner" || token !== GRANT) throw new Error("denied");
        if (state.ended || generation !== 1) throw new RunnerWorkFencedError("fenced");
        const type = runId === "review" ? "review" : "run";
        return {
          command: {
            type,
            repository: repositoryOf(runId === "folder" ? runId : "app"),
          } as unknown as RunnerCommand,
          branch: "paws/fixture",
        } as never;
      },
    },
    helpers: {
      async current(commandId) {
        if (commandId !== "helper") throw new HelperFencedError("fenced");
        return { command: { repositories: ["fixture/library"] } } as never;
      },
    },
    source: repositorySourceFor({
      async gitAccess(repository) {
        state.onAccess?.();
        if (state.access) return state.access();
        if (repository === FOLDER)
          return { state: "ready", value: { url: folderCopy(), signIn: null } };
        const signIn = { username: "paws", token: TOKEN, expiresAt: Date.now() + 60_000 };
        return {
          state: "ready",
          value: { url: options.url(repository.split("/")[1]!), signIn },
        };
      },
    }),
    listed: async (_, repository) => (repository === "fixture/library" ? repository : null),
    hostAnswerMs: options.hostAnswerMs,
  });
  const listener = await startRunnerListener({
    tls: { ...server, ca },
    log: (line) => journal.push(line),
    authorize: () => "runner",
    observe: (labels) => observed.push(labels),
    idleMs: options.idleMs,
    fetch: async (from, _, runner) => (await proxy(from, runner)) ?? Response.json({ other: true }),
  });
  cleanup.push(() => listener.stop());
  return { port: listener.port, base: `https://localhost:${listener.port}`, observed };
}

const signedIn = (token = GRANT) => [
  ...["-c", `http.sslCAInfo=${caPath}`, "-c", `http.sslCert=${client.certPath}`],
  ...["-c", `http.sslKey=${client.keyPath}`],
  ...["-c", `http.extraHeader=Authorization: Bearer ${token}`],
];

type Answer = { status: number; body: string; headers: Record<string, unknown> };

function ask(
  port: number,
  path: string,
  options: {
    method?: string;
    token?: string | null;
    headers?: Record<string, string>;
    body?: Uint8Array;
    agent?: Agent;
  } = {},
): Promise<Answer> {
  const token = options.token === undefined ? GRANT : options.token;
  return new Promise((resolve, reject) => {
    const outgoing = request(
      {
        ...{ hostname: "localhost", port, path, ca: server.cert },
        ...{ cert: readFileSync(client.certPath), key: readFileSync(client.keyPath) },
        method: options.method ?? (options.body ? "POST" : "GET"),
        agent: options.agent ?? false,
        headers: {
          ...(token === null ? {} : { authorization: `Bearer ${token}` }),
          ...(options.body ? { "content-length": options.body.byteLength } : {}),
          ...options.headers,
        },
      },
      (response) => {
        const parts: Buffer[] = [];
        response.on("data", (part: Buffer) => parts.push(part));
        response.on("error", reject);
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(parts).toString(),
            headers: response.headers,
          }),
        );
      },
    );
    outgoing.on("error", reject);
    outgoing.end(options.body);
  });
}

function expectNoSecrets(text: string, port: number) {
  expect(text).not.toContain(TOKEN);
  expect(text).not.toContain(SIGN_IN);
  expect(text).not.toContain(String(port));
  expect(text).not.toContain("127.0.0.1");
}

const denied = { error: "Runner repository access is denied." };
const fenced = { error: "Runner work is fenced.", code: "fenced" };
const unavailable = { error: "The repository is unavailable. Try again." };

test("Git clones a repository from Paws, whole and without file contents, and fetches one file later", async () => {
  const host = gitHost();
  const { base, observed } = await paws(host);
  const full = join(root, "full");
  await ok([...signedIn(), "clone", "-q", `${base}${own}`, full]);
  expect(await ok(["-C", full, "rev-list", "--count", "--objects", "--all"])).toBe(
    String(BLOBS + 102),
  );
  expect(host.asked.every((asked) => asked.authorization === SIGN_IN)).toBe(true);
  expect(host.asked.some((asked) => asked.version === "version=2")).toBe(true);

  const lazy = join(root, "lazy");
  const clone = [...signedIn(), "clone", "-q", "--filter=blob:none", "--no-checkout"];
  await ok([...clone, `${base}${own}`, lazy]);
  const missing = () => ok(["-C", lazy, "rev-list", "--objects", "--all", "--missing=print"]);
  expect((await missing()).match(/^\?/gm)).toHaveLength(BLOBS);
  expect(await ok(["-C", lazy, ...signedIn(), "show", "HEAD:d7/f7"])).toBe("app file 7");
  expect((await missing()).match(/^\?/gm)).toHaveLength(BLOBS - 1);

  // Why: Naming every missing file makes one request above 1 MiB, the limit of other routes.
  await ok(["-C", lazy, ...signedIn(), "checkout", "-q", "main"]);
  expect(Math.max(...host.asked.map((asked) => asked.bytes))).toBeGreaterThan(1_048_576);
  expect(readFileSync(join(lazy, "d99/f29999"), "utf8")).toBe("app file 29999\n");
  expect(new Set(observed.map((labels) => labels.route))).toEqual(
    new Set(["/v1/runs/:id/git/info/refs", "/v1/runs/:id/git/git-upload-pack"]),
  );
}, 60_000);

test("Git clones the copy of a local folder in both versions of its protocol, and no host is asked", async () => {
  const seen = journal.length;
  const host = gitHost();
  const { base, port } = await paws(host);
  await ok(["clone", "-q", "--bare", remote("app"), folderCopy()]);
  for (const key of ["allowFilter", "allowAnySHA1InWant"])
    await ok(["-C", folderCopy(), "config", `uploadpack.${key}`, "true"]);
  await ok(["-C", folderCopy(), "config", "uploadpack.hideRefs", "refs/paws"]);
  await ok(["-C", folderCopy(), "update-ref", "refs/paws/copied/x", "main"]);
  const url = `${base}/v1/runs/folder/git/1/${encodeURIComponent(FOLDER)}`;
  for (const version of ["0", "2"]) {
    const speak = [...signedIn(), "-c", `protocol.version=${version}`];
    const full = join(root, `folder-${version}`);
    await ok([...speak, "clone", "-q", url, full]);
    expect(await ok(["-C", full, "rev-list", "--count", "--objects", "--all"])).toBe(
      String(BLOBS + 102),
    );
    expect(await ok([...speak, "ls-remote", url])).not.toContain("refs/paws");
    const lazy = join(root, `folder-lazy-${version}`);
    await ok([...speak, "clone", "-q", "--filter=blob:none", "--no-checkout", url, lazy]);
    expect(await ok(["-C", lazy, ...speak, "show", "HEAD:d7/f7"])).toBe("app file 7");
    expect((await git([...speak, "-C", full, "push", url, "main:other"])).code).not.toBe(0);
  }
  rmSync(folderCopy(), { recursive: true });
  const refs = `/v1/runs/folder/git/1/${encodeURIComponent(FOLDER)}/${REFS}`;
  const gone = await ask(port, refs);
  expect([gone.status, JSON.parse(gone.body)]).toEqual([503, unavailable]);
  expect(host.asked).toEqual([]);
  expect(JSON.stringify([gone, journal.slice(seen)])).not.toContain(root);
}, 60_000);

test("a run reads a repository from the person's list, and a helper only its command's", async () => {
  const host = gitHost();
  const { base, port } = await paws(host);
  for (const path of [
    "/v1/runs/run/git/1/fixture%2Flibrary",
    "/v1/helper-commands/helper/git/fixture%2Flibrary",
  ])
    expect(await ok([...signedIn(), "ls-remote", `${base}${path}`, "main"])).toEndWith(
      "refs/heads/main",
    );
  const before = host.asked.length;
  for (const path of [
    "/v1/runs/run/git/1/fixture%2Fsecret",
    "/v1/runs/review/git/1/fixture%2Flibrary",
    "/v1/helper-commands/helper/git/fixture%2Fapp",
    "/v1/runs/run/git/1/fixture%2F..%2Fapp",
    "/v1/runs/run/git/0/fixture%2Fapp",
  ])
    expect([path, (await ask(port, `${path}/${REFS}`)).status]).toEqual([path, 403]);
  expect(host.asked).toHaveLength(before);
});

test("ended work, another grant and a push are refused before the host is asked", async () => {
  const host = gitHost();
  const state: State = {};
  const { base, port } = await paws({ ...host, state });
  const refs = `${own}/${REFS}`;
  for (const token of [null, "x".repeat(43)]) {
    const answer = await ask(port, refs, { token });
    expect([answer.status, JSON.parse(answer.body)]).toEqual([403, denied]);
  }
  for (const path of ["info/refs?service=git-receive-pack", "info/refs", `${REFS}&x=1`, "HEAD"])
    expect((await ask(port, `${own}/${path}`)).status).toBe(403);
  const body = new TextEncoder().encode("0000");
  const headers = { "content-type": "application/x-git-receive-pack-request" };
  expect((await ask(port, `${own}/git-receive-pack`, { body, headers })).status).toBe(403);
  const work = join(root, "work");
  await ok(["init", "-q", "-b", "main", work]);
  const identity = ["-c", "user.name=A", "-c", "user.email=a@example.invalid"];
  await ok(["-C", work, ...identity, "commit", "-q", "--allow-empty", "-m", "x"]);
  const pushed = await git(["-C", work, ...signedIn(), "push", `${base}${own}`, "main:other"]);
  expect(pushed.code).not.toBe(0);
  expect(pushed.err).toContain("403");

  const old = await ask(port, `/v1/runs/run/git/2/fixture%2Fapp/${REFS}`);
  expect([old.status, JSON.parse(old.body)]).toEqual([409, fenced]);
  const helper = await ask(port, `/v1/helper-commands/old/git/fixture%2Flibrary/${REFS}`);
  expect([helper.status, JSON.parse(helper.body)]).toEqual([409, fenced]);
  state.ended = true;
  const ended = await ask(port, refs);
  expect([ended.status, JSON.parse(ended.body)]).toEqual([409, fenced]);
  state.ended = false;
  state.onAccess = () => (state.ended = true);
  expect((await ask(port, refs)).status).toBe(409);
  expect(host.asked).toEqual([]);
});

test("a redirect stays on the host, and another host never gets the token", async () => {
  const other = gitHost();
  let target = "";
  const host = gitHost((from) => {
    const { pathname, search } = new URL(from.url);
    if (!pathname.startsWith("/old.git")) return null;
    const location = `${target}${pathname.slice("/old.git".length)}${search}`;
    return new Response(null, { status: 307, headers: { location } });
  });
  const { base, port } = await paws({ url: () => host.url("old") });
  target = "/library.git";
  const copy = join(root, "moved");
  await ok([...signedIn(), "clone", "-q", `${base}${own}`, copy]);
  expect(readFileSync(join(copy, "d1/f1"), "utf8")).toBe("library file 1\n");
  for (const [to, status] of [
    [other.url("library"), 403],
    [`https://127.0.0.1:${host.port}/library.git`, 403],
    ["/old.git", 503],
    ["/library.git/elsewhere?to=", 503],
  ] as const) {
    target = to;
    const answer = await ask(port, `${own}/${REFS}`);
    expect([to, answer.status]).toEqual([to, status]);
    expect(answer.headers.location).toBeUndefined();
    expectNoSecrets(answer.body, host.port);
  }
  expect(other.asked).toEqual([]);
});

test("a host that fails, refuses or stays silent gives a short answer without its address", async () => {
  const seen = journal.length;
  const never = new Promise<Response>(() => {});
  let answer: () => Response | Promise<Response> = () => never;
  const host = gitHost(() => answer());
  const state: State = {};
  const { port } = await paws({ ...host, state, hostAnswerMs: 50 });
  const refs = () => ask(port, `${own}/${REFS}`);
  const expectUnavailable = async () => {
    const got = await refs();
    expect([got.status, JSON.parse(got.body)]).toEqual([503, unavailable]);
    expectNoSecrets(JSON.stringify(got), host.port);
  };
  await expectUnavailable();
  for (const status of [401, 404, 500]) {
    answer = () => new Response(`${TOKEN} at ${host.url("app")}`, { status });
    await expectUnavailable();
  }
  answer = () => new Response(TOKEN);
  await expectUnavailable();
  const signIn = { username: "paws", token: TOKEN, expiresAt: Date.now() + 60_000 };
  for (const url of [`http://127.0.0.1:1/x${TOKEN}`, `http://host.example.invalid/${TOKEN}`]) {
    state.access = () => ({ state: "ready", value: { url, signIn } });
    await expectUnavailable();
  }
  state.access = () => ({ state: "unavailable", message: `${TOKEN} ${host.url("app")}` });
  await expectUnavailable();
  state.access = () => {
    throw new Error(`${TOKEN} ${host.url("app")}`);
  };
  await expectUnavailable();
  state.access = () => ({ state: "refused", message: `${TOKEN} ${host.url("app")}` });
  const refused = await refs();
  expect([refused.status, JSON.parse(refused.body)]).toEqual([403, denied]);
  const lines = journal.slice(seen).join("\n");
  expect(lines).toContain("reason=status_404");
  expect(lines).toContain("reason=no_answer");
  expectNoSecrets(lines, host.port);
});

test("requests above the limit get 413, sent as they are or packed", async () => {
  const host = gitHost();
  const { port } = await paws(host);
  const path = `${own}/git-upload-pack`;
  const over = new Uint8Array(GIT_READ_BODY_LIMIT + 1);
  const packed = { "content-type": ASK, "content-encoding": "gzip" };
  expect((await ask(port, path, { body: over, headers: { "content-type": ASK } })).status).toBe(
    413,
  );
  expect((await ask(port, path, { body: gzipSync(over), headers: packed })).status).toBe(413);
  const garbage = new TextEncoder().encode("not packed");
  expect((await ask(port, path, { body: garbage, headers: packed })).status).toBe(403);
  expect(host.asked).toEqual([]);
  // Why: Other routes keep their 1 MiB limit.
  const other = new Uint8Array(1_048_577);
  expect((await ask(port, "/v1/runs/run/other", { body: other })).status).toBe(413);
});

const stream = (body: ReadableStream<Uint8Array>) =>
  new Response(body, {
    headers: { "content-type": "application/x-git-upload-pack-advertisement" },
  });

test("a big answer waits for the runner instead of filling memory, and may finish after the run ends", async () => {
  const chunk = new Uint8Array(65_536);
  const total = 1_600;
  let sent = 0;
  const host = gitHost(() =>
    stream(
      new ReadableStream({
        pull(controller) {
          if (sent++ === total) controller.close();
          else controller.enqueue(chunk);
        },
      }),
    ),
  );
  const state: State = {};
  const { port } = await paws({ ...host, state });
  const received = await new Promise<number>((resolve, reject) => {
    const outgoing = request(
      {
        ...{ hostname: "localhost", port, path: `${own}/${REFS}`, ca: server.cert, agent: false },
        ...{ cert: readFileSync(client.certPath), key: readFileSync(client.keyPath) },
        headers: { authorization: `Bearer ${GRANT}` },
      },
      async (response) => {
        response.on("error", reject);
        let last = -1;
        await waitFor(() => {
          const still = sent > 0 && sent === last;
          last = sent;
          return still;
        });
        expect(sent).toBeLessThan(total / 2);
        state.ended = true;
        let bytes = 0;
        response.on("data", (part: Buffer) => (bytes += part.length));
        response.on("end", () => resolve(bytes));
      },
    );
    outgoing.on("error", reject);
    outgoing.end();
  });
  expect(received).toBe(chunk.length * total);
  expect((await ask(port, `${own}/${REFS}`)).status).toBe(409);
}, 20_000);

test("a silent clone outlives the idle limit, and the next request on its connection doesn't", async () => {
  const waits: (() => void)[] = [];
  const host = gitHost(() =>
    stream(
      new ReadableStream({
        async start(controller) {
          controller.enqueue(new TextEncoder().encode("first "));
          await new Promise<void>((resolve) => waits.push(resolve));
          controller.enqueue(new TextEncoder().encode("last"));
          controller.close();
        },
      }),
    ),
  );
  const idle = 200;
  const { port } = await paws({ ...host, idleMs: { request: idle, gitRead: 30_000 } });
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  cleanup.push(() => agent.destroy());
  const closed: number[] = [];
  agent.on("free", (socket) => socket.once("close", () => closed.push(Date.now())));
  const clone = ask(port, `${own}/${REFS}`, { agent });
  await waitFor(() => waits.length === 1);
  const silent = Date.now();
  await waitFor(() => Date.now() - silent > idle * 4);
  waits[0]!();
  expect(await clone).toEqual(expect.objectContaining({ status: 200, body: "first last" }));
  const free = Date.now();
  await waitFor(() => closed.length > 0);
  expect(closed[0]! - free).toBeLessThan(5_000);
});

test("a host that breaks off mid-answer ends the clone without naming itself", async () => {
  const seen = journal.length;
  const broken = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data(socket) {
        socket.write(
          "HTTP/1.1 200 OK\r\ncontent-type: application/x-git-upload-pack-advertisement\r\ncontent-length: 100\r\n\r\npart",
        );
        socket.end();
      },
    },
  });
  cleanup.push(() => broken.stop(true));
  const { base } = await paws({ url: () => `http://127.0.0.1:${broken.port}/app.git` });
  const cut = await git([...signedIn(), "ls-remote", `${base}${own}`]);
  expect(cut.code).not.toBe(0);
  expectNoSecrets(cut.err, broken.port);
  const lines = journal.slice(seen).join("\n");
  expect(lines).toContain("git-read failed repository=fixture/app step=refs");
  expectNoSecrets(lines, broken.port);
});

function asking(address: string) {
  const { origin, pathname, username, password } = new URL(address);
  const login = Buffer.from(`${username}:${password}`).toString("base64");
  return { url: `${origin}${pathname}`, headers: { authorization: `Basic ${login}` } };
}
const refs = (address: string) => {
  const { url, headers } = asking(address);
  return fetch(`${url}/${REFS}`, { headers });
};

function relayTo(base: string, grant: (target: GitReadTarget) => string | null = () => GRANT) {
  const targets: GitReadTarget[] = [];
  const relay = createGitRelay({
    origin: base,
    serverCa: server.cert,
    identity: () => ({
      key: readFileSync(client.keyPath, "utf8"),
      certificate: readFileSync(client.certPath, "utf8"),
    }),
    async grant(target) {
      targets.push(target);
      return grant(target);
    },
  });
  const run = (repository = "fixture/app", runId = "run") =>
    relay.open({ kind: "run", runId, generation: 1, repository });
  return { relay, run, targets };
}

test("a relay on the machine lets Git read without a certificate, with a fresh grant for each request", async () => {
  const host = gitHost();
  const { base } = await paws(host);
  const { run, targets } = relayTo(base);
  const first = await run();
  const lazy = join(root, "relay-lazy");
  await ok(["clone", "-q", "--bare", "--filter=blob:none", first.url, lazy]);
  expect(targets.length).toBeGreaterThanOrEqual(2);
  await first.close();
  await first.close();
  expect((await git(["-C", lazy, "cat-file", "-p", "HEAD:d7/f7"])).code).not.toBe(0);

  const second = await run();
  expect(second.url).not.toBe(first.url);
  await ok(["-C", lazy, "config", "remote.origin.url", second.url]);
  expect(await ok(["-C", lazy, "cat-file", "-p", "HEAD:d7/f7"])).toBe("app file 7");
  await second.close();

  const helper = await relayTo(base, () => null).relay.open({
    kind: "helper",
    commandId: "helper",
    repository: "fixture/library",
  });
  expect(await ok(["ls-remote", helper.url, "main"])).toEndWith("refs/heads/main");
  await helper.close();
}, 60_000);

test("the runner's own Git clones, fetches a branch and reads one file through a relay, and never pushes there", async () => {
  const { run } = relayTo((await paws(gitHost())).base);
  const code = await run();
  const source = { remoteUrl: code.url, token: null, cwd: root, dest: "relay-own.git" };
  const runner = { ...source, env: { PATH: "/usr/bin:/bin", HOME: root } };
  await runGitHubGit({ operation: "clone", ...runner, filter: "blob:none" });
  const mirror = ["-C", join(root, "relay-own.git")];
  expect(await ok([...mirror, "config", "remote.origin.url"])).toBe(asking(code.url).url);
  const head = await ok([...mirror, "rev-parse", "main"]);
  await ok([...mirror, "update-ref", "-d", "refs/heads/main"]);
  await runGitHubGit({
    ...{ operation: "fetch", ...runner },
    refspec: "+refs/heads/main:refs/heads/main",
  });
  expect(await ok([...mirror, "rev-parse", "main"])).toBe(head);
  const [, , blob] = (await ok([...mirror, "ls-tree", "main", "d7/f7"])).split(/\s/);
  await runGitHubGit({ operation: "fetch", ...runner, objects: [blob!] });
  await code.close();
  expect(await ok([...mirror, "cat-file", "-p", blob!])).toBe("app file 7");

  const push = { operation: "push", ...runner, refspec: "HEAD:refs/heads/main" } as const;
  await expect(runGitHubGit(push)).rejects.toThrow("publication requires an HTTPS URL");
  const other = { operation: "fetch", ...runner, remoteUrl: "http://127.0.0.1:1/other" } as const;
  await expect(runGitHubGit(other)).rejects.toThrow("publication requires an HTTPS URL");
}, 60_000);

test("the runner's own Git never shows a relay's secret in its arguments", async () => {
  const code = await relayTo((await paws(gitHost())).base).run();
  const secret = new URL(code.url).password;
  const seen = join(root, "arguments");
  const bin = join(root, "traced-git");
  writeFileSync(bin, `#!/bin/sh\necho "$@" >> '${seen}'\nexec /usr/bin/git "$@"\n`, {
    mode: 0o755,
  });
  const source = { remoteUrl: code.url, token: null, cwd: root, dest: "relay-args.git" };
  const runner = { ...source, gitBin: bin, env: { PATH: "/usr/bin:/bin", HOME: root } };
  await runGitHubGit({ operation: "clone", ...runner, filter: "blob:none" });
  const refspec = "+refs/heads/main:refs/heads/main";
  await runGitHubGit({ operation: "fetch", ...runner, refspec });
  await code.close();
  const gone = await runGitHubGit({ operation: "fetch", ...runner, refspec }).catch(String);
  expect(gone).toContain("access 'Paws/'");
  expect(redact("", code.url)).toBe("Paws");
  const shown = readFileSync(seen, "utf8");
  expect(shown).toContain(asking(code.url).url);
  expect(shown).not.toContain(secret);
}, 60_000);

test("a relay answers for its own repository only, never pushes and shows neither Paws nor the host", async () => {
  const host = gitHost();
  const { base, port } = await paws(host);
  const { run } = relayTo(base);
  const code = await run();
  const { url, headers } = asking(code.url);
  const { origin } = new URL(url);
  const before = host.asked.length;
  for (const [method, path] of [
    ["GET", `/${REFS}`],
    ["GET", `/gitx/${REFS}`],
    ["GET", "/git"],
    ["GET", "/git/info/refs?service=git-receive-pack"],
    ["POST", "/git/git-receive-pack"],
    ["POST", "/git/../../../../runs/run/git/1/fixture%2Flibrary/git-upload-pack"],
    ["POST", `/git/${REFS}`],
  ] as const)
    expect([path, (await fetch(`${origin}${path}`, { method, headers })).status]).toEqual([
      path,
      404,
    ]);
  const other = asking((await run("fixture/library")).url).headers;
  for (const wrong of [{}, { authorization: "Basic cGF3czo=" }, other]) {
    const unknown = await fetch(`${url}/${REFS}`, { headers: wrong });
    expect([unknown.status, unknown.headers.get("www-authenticate")]).toEqual([
      401,
      'Basic realm="Paws"',
    ]);
  }
  expect(host.asked).toHaveLength(before);

  const big = new Uint8Array(GIT_READ_BODY_LIMIT + 1);
  const upload = `${url}/git-upload-pack`;
  expect((await fetch(upload, { method: "POST", body: big, headers })).status).toBe(413);
  await code.close();

  const secret = await run("fixture/secret");
  const refused = await refs(secret.url);
  expect(refused.status).toBe(403);
  const shown = JSON.stringify([[...refused.headers], await refused.text()]);
  expectNoSecrets(shown, host.port);
  expect(shown).not.toContain(String(port));
  await secret.close();
}, 60_000);

test("a relay without a grant or without Paws answers 503, and closing it ends a clone under way", async () => {
  const host = gitHost();
  const { base } = await paws(host);
  const refusing = await relayTo(base, () => {
    throw new Error("no grant");
  }).run();
  expect((await refs(refusing.url)).status).toBe(503);
  await refusing.close();
  const away = await relayTo("https://localhost:1").run();
  expect((await refs(away.url)).status).toBe(503);
  await away.close();

  let waiting = false;
  const slow = gitHost((from) => {
    if (from.method !== "POST") return null;
    waiting = true;
    return new Promise<Response>(() => {});
  });
  const code = await relayTo((await paws(slow)).base).run();
  const clone = git(["clone", "-q", "--bare", code.url, join(root, "relay-cut")]);
  await waitFor(() => waiting);
  await code.close();
  expect((await clone).code).not.toBe(0);
}, 60_000);
