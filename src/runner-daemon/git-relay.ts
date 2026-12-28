import { journalCaught } from "../journal";
import { GIT_READ_BODY_LIMIT, type GitReadTarget } from "../runner-protocol";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { pipeline } from "node:stream/promises";
import { pawsRequest, proxyRefusal } from "./transport";

// Security: The URL holds a random password, works for one target only and stops with close().
export interface GitRelay {
  open(target: GitReadTarget): Promise<Readonly<{ url: string; close(): Promise<void> }>>;
}

const ANSWER_IDLE_MS = 10 * 60_000;
const STEPS = [
  { method: "GET", path: "/info/refs?service=git-upload-pack" },
  { method: "POST", path: "/git-upload-pack" },
] as const;

function targetPath(target: GitReadTarget): string {
  const part = encodeURIComponent;
  if (target.kind === "run")
    return `/v1/runs/${part(target.runId)}/git/${target.generation}/${part(target.repository)}`;
  if (target.kind === "helper")
    return `/v1/helper-commands/${part(target.commandId)}/git/${part(target.repository)}`;
  return `/v1/repository-commands/${part(target.commandId)}/git`;
}

function refuse(response: ServerResponse, status: number): void {
  response.writeHead(status, { "cache-control": "no-store", connection: "close" }).end();
}

export async function boundedBody(
  incoming: IncomingMessage,
  limit = GIT_READ_BODY_LIMIT,
): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of incoming as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

export interface PawsConnection {
  origin: string;
  serverCa?: string;
  token(): string;
}

export async function askPaws(
  paws: PawsConnection,
  input: {
    method: "GET" | "POST";
    path: string;
    headers: Record<string, string>;
    grant: string | null;
    body?: Buffer;
    signal: AbortSignal;
  },
): Promise<IncomingMessage> {
  const { body, grant } = input;
  const started = performance.now();
  const outgoing = pawsRequest(
    {
      origin: paws.origin,
      path: input.path,
      method: input.method,
      token: paws.token(),
      ...(paws.serverCa ? { serverCa: paws.serverCa } : {}),
      ...(grant === null ? {} : { runGrant: grant }),
    },
    {
      agent: false,
      signal: input.signal,
      headers: { ...input.headers, ...(body ? { "content-length": body.length } : {}) },
    },
  );
  outgoing.setTimeout(ANSWER_IDLE_MS, () => outgoing.destroy(new Error("Paws sent nothing.")));
  const answered = once(outgoing, "response") as Promise<[IncomingMessage]>;
  outgoing.end(body);
  const [answer] = await answered;
  outgoing.on("error", (error) => answer.destroy(error));
  const refused = proxyRefusal(
    { ...input, origin: paws.origin },
    answer,
    Math.round(performance.now() - started),
  );
  if (refused) {
    outgoing.destroy();
    throw refused;
  }
  return answer;
}

export function createGitRelay(
  options: PawsConnection & { grant(target: GitReadTarget): Promise<string | null> },
): GitRelay {
  async function ask(
    target: GitReadTarget,
    step: (typeof STEPS)[number],
    incoming: IncomingMessage,
    response: ServerResponse,
    signal: AbortSignal,
  ): Promise<void> {
    const body = step.method === "POST" ? await boundedBody(incoming) : undefined;
    if (body === null) return refuse(response, 413);
    // Why: A grant lives at most a minute and one clone takes several requests, so each asks anew.
    const grant = await options.grant(target);
    const passed = ["content-type", "content-encoding", "git-protocol"].flatMap((name) => {
      const value = incoming.headers[name];
      return typeof value === "string" ? [[name, value] as const] : [];
    });
    const answer = await askPaws(options, {
      method: step.method,
      path: `${targetPath(target)}${step.path}`,
      headers: Object.fromEntries(passed),
      grant,
      ...(body ? { body } : {}),
      signal,
    });
    const type = answer.headers["content-type"];
    response.writeHead(answer.statusCode ?? 502, {
      "cache-control": "no-store",
      ...(type ? { "content-type": type } : {}),
    });
    await pipeline(answer, response, { signal });
  }

  return {
    async open(target) {
      const secret = randomBytes(32).toString("base64url");
      const login = Buffer.from(`Basic ${Buffer.from(`paws:${secret}`).toString("base64")}`);
      const stop = new AbortController();
      const server = createServer((incoming, response) => {
        const given = Buffer.from(incoming.headers.authorization ?? "");
        if (given.length !== login.length || !timingSafeEqual(given, login)) {
          response.setHeader("www-authenticate", 'Basic realm="Paws"');
          return refuse(response, 401);
        }
        const step = STEPS.find(
          ({ method, path }) => method === incoming.method && `/git${path}` === incoming.url,
        );
        if (!step) return refuse(response, 404);
        const gone = new AbortController();
        response.once("close", () => gone.abort());
        const signal = AbortSignal.any([stop.signal, gone.signal]);
        ask(target, step, incoming, response, signal).catch((error: unknown) => {
          if (!signal.aborted) journalCaught(error, "runner-daemon.git-relay.ask", null);
          // Why: A cut-off answer must not look complete to Git.
          if (response.headersSent) response.destroy();
          else refuse(response, 503);
        });
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const { port } = server.address() as AddressInfo;
      return {
        url: `http://paws:${secret}@127.0.0.1:${port}/git`,
        async close() {
          if (stop.signal.aborted) return;
          stop.abort();
          const closed = once(server, "close");
          server.close();
          server.closeAllConnections();
          await closed;
        },
      };
    },
  };
}
