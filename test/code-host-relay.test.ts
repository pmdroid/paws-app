import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CodeHost } from "../src/plugins";
import { createCodeHostRelay } from "../src/runner-daemon";
import {
  createReadApp,
  gitHubRead,
  JOB_LOG,
  openCodeHostRead,
  READ_GRANT,
  READ_TOKEN,
  standInGitHub,
} from "./code-host-read";
import { waitFor } from "./wait-for";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Read = NonNullable<CodeHost["agentRead"]>;
type Said = { status: number; headers: Record<string, unknown>; body: string };

const file = (body: string): Read => {
  return async () => ({ state: "ready", value: new Response(body) });
};
const never: Read = (_repository, _request, call) =>
  new Promise((_, reject) => {
    call?.signal?.addEventListener("abort", () => reject(new Error("The read was dropped.")));
  });

function ask(
  socketPath: string,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<Said> {
  const { method = "GET", headers = {}, body } = options;
  return new Promise((resolve, reject) => {
    const outgoing = request(
      { socketPath, path, method, headers: { host: "api.github.com", ...headers }, agent: false },
      (answer) => {
        const chunks: Buffer[] = [];
        answer.on("data", (chunk: Buffer) => chunks.push(chunk));
        answer.on("error", reject);
        answer.on("close", () => {
          if (!answer.complete) return reject(new Error("The answer broke off."));
          const text = Buffer.concat(chunks).toString();
          resolve({ status: answer.statusCode ?? 0, headers: answer.headers, body: text });
        });
      },
    );
    outgoing.on("error", reject);
    outgoing.end(body);
  });
}
const message = (said: Said) => (JSON.parse(said.body) as { message: string }).message;

async function relayTo(
  read: CodeHost["agentRead"],
  options: { origin?: string; timeoutMs?: number; grant?: () => Promise<string> } = {},
) {
  const paws = await openCodeHostRead(read);
  cleanups.push(() => paws.close());
  const grants: { runId: string; generation: number }[] = [];
  const relay = createCodeHostRelay({
    origin: options.origin ?? paws.origin,
    serverCa: paws.serverCa,
    token: () => paws.token,
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    async grant(turn) {
      grants.push(turn);
      return options.grant ? options.grant() : READ_GRANT;
    },
  });
  const root = mkdtempSync(join(tmpdir(), "paws-relay-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, "turn.gh");
  const open = async (runId = "run") => {
    const turn = { runId, generation: 1 };
    const opened = await relay.open(turn, { directory, gid: process.getgid!() });
    cleanups.push(() => opened.close());
    return opened;
  };
  return { paws, grants, directory, open };
}

test("gh reads GitHub through the turn's socket, with a new grant for each request and no token on the way", async () => {
  const github = standInGitHub(({ url }) =>
    url === JOB_LOG
      ? new Response("all of the log")
      : url.endsWith("/logs")
        ? new Response(null, { status: 302, headers: { location: JOB_LOG } })
        : Response.json([{ number: 7 }], {
            headers: { link: '<https://api.github.com/next?page=2>; rel="next"', etag: '"one"' },
          }),
  );
  cleanups.push(github.restore);
  const app = createReadApp();
  const { paws, grants, open } = await relayTo(gitHubRead(() => app));
  const { socketPath } = await open();
  const headers = { authorization: "token paws", accept: "application/vnd.github+json" };
  const pulls = await ask(socketPath, "/repos/acme/widgets/pulls?per_page=1", { headers });
  expect(pulls.status).toBe(200);
  expect(JSON.parse(pulls.body)).toEqual([{ number: 7 }]);
  expect(pulls.headers).toMatchObject({
    etag: '"one"',
    link: '<https://api.github.com/next?page=2>; rel="next"',
  });
  const log = await ask(socketPath, "/repos/acme/widgets/actions/jobs/1/logs", { headers });
  expect(log).toMatchObject({ status: 200, body: "all of the log" });
  const query = JSON.stringify({ query: "query { viewer { login } }" });
  const graphql = { method: "POST", body: query, headers: { "content-type": "application/json" } };
  expect((await ask(socketPath, "/graphql", graphql)).status).toBe(200);
  expect(grants).toEqual(Array(3).fill({ runId: "run", generation: 1 }));
  expect(github.asked[0]).toMatchObject({
    url: "https://api.github.com/repos/acme/widgets/pulls?per_page=1",
    headers: { accept: "application/vnd.github+json", authorization: `Bearer ${READ_TOKEN}` },
  });
  const seen = JSON.stringify([pulls, log, paws.journal]);
  expect(seen).not.toContain(READ_TOKEN);
  expect(seen).not.toContain(READ_GRANT);
});

test("a write is refused with Paws' reason and never reaches GitHub", async () => {
  const github = standInGitHub(() => Response.json({}));
  cleanups.push(github.restore);
  const app = createReadApp();
  const { open } = await relayTo(gitHubRead(() => app));
  const { socketPath } = await open();
  for (const [method, path, body] of [
    ["POST", "/repos/acme/widgets/issues/7/comments", '{"body":"hello"}'],
    ["DELETE", "/repos/acme/widgets/git/refs/heads/main", ""],
    ["POST", "/graphql", '{"query":"mutation { addStar(input: {}) { clientMutationId } }"}'],
  ] as const) {
    const said = await ask(socketPath, path, { method, body });
    expect(said.status).toBe(403);
    expect(message(said)).toStartWith("Paws lets the agent read GitHub, not change it.");
  }
  expect(github.asked).toEqual([]);
});

test("only the runner and the agent's group reach the socket, and nothing is left when the turn ends", async () => {
  const { directory, open } = await relayTo(file("read"));
  const { socketPath, close } = await open();
  expect(socketPath).toBe(join(directory, "api.sock"));
  expect(statSync(directory).mode & 0o777).toBe(0o750);
  expect(statSync(socketPath).mode & 0o777).toBe(0o660);
  expect((await ask(socketPath, "/repos/acme/widgets")).body).toBe("read");
  await close();
  expect(existsSync(directory)).toBe(false);
  await expect(ask(socketPath, "/repos/acme/widgets")).rejects.toThrow();
});

test("a socket left by a runner that crashed is replaced", async () => {
  const { open } = await relayTo(file("read"));
  await open();
  const { socketPath } = await open();
  expect((await ask(socketPath, "/repos/acme/widgets")).body).toBe("read");
});

test("a turn that has ended in Paws and a host that can't be read answer with a sentence", async () => {
  const away = await relayTo(undefined);
  const none = await ask((await away.open()).socketPath, "/repos/acme/widgets");
  expect(none.status).toBe(404);
  expect(message(none)).toBe("`gh` isn't available for this code host");
  const { paws, open } = await relayTo(file("read"));
  const { socketPath } = await open();
  paws.state.ended = true;
  const ended = await ask(socketPath, "/repos/acme/widgets");
  expect(ended.status).toBe(409);
  expect(message(ended)).toBe("This turn has ended.");
});

test("a request over 256 KB never reaches Paws", async () => {
  const { grants, open } = await relayTo(file("read"));
  const { socketPath } = await open();
  const body = "x".repeat(256 * 1024 + 1);
  const said = await ask(socketPath, "/graphql", { method: "POST", body });
  expect(said.status).toBe(413);
  expect(message(said)).toBe("The request is larger than 256 KB.");
  expect(grants).toEqual([]);
});

test("the ninth read at once is refused, and closing the socket ends the eight under way", async () => {
  let reading = 0;
  const { open } = await relayTo((...read) => {
    reading++;
    return never(...read);
  });
  const { socketPath, close } = await open();
  const held = Array.from({ length: 8 }, () => ask(socketPath, "/repos/acme/widgets"));
  const settled = Promise.allSettled(held);
  await waitFor(() => reading === 8, { what: "eight reads" });
  const ninth = await ask(socketPath, "/repos/acme/widgets");
  expect(ninth.status).toBe(429);
  expect(message(ninth)).toBe("Too many reads at once. Try again.");
  await close();
  expect((await settled).map(({ status }) => status)).toEqual(Array(8).fill("rejected"));
});

test("a read that Paws doesn't answer in time, or without a grant, says to try again", async () => {
  const slow = await relayTo(never, { timeoutMs: 300 });
  const refused = await relayTo(file("read"), {
    grant: async () => Promise.reject(new Error("no grant")),
  });
  const away = await relayTo(file("read"), { origin: "https://localhost:1" });
  for (const { open } of [slow, refused, away]) {
    const said = await ask((await open()).socketPath, "/repos/acme/widgets");
    expect(said.status).toBe(503);
    expect(message(said)).toBe("Paws can't read the code host right now. Try again.");
  }
});

test("an answer that breaks off doesn't look complete", async () => {
  const { open } = await relayTo(async () => {
    let sent = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) return controller.error(new Error("GitHub hung up"));
        sent = true;
        controller.enqueue(new TextEncoder().encode("half of the log"));
      },
    });
    return { state: "ready", value: new Response(body) };
  });
  const { socketPath } = await open();
  // Why: The cut can come before the first bytes left Paws. Then the socket still answers, with a refusal.
  const said = await ask(socketPath, "/repos/acme/widgets/actions/jobs/1/logs").catch(() => null);
  expect(said?.status ?? 503).toBe(503);
});
