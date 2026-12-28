import { journalCaught } from "../journal";
import {
  CODE_HOST_READ_BODY_LIMIT,
  CODE_HOST_READ_MS,
  codeHostReadHeaders,
  codeHostReadPath,
} from "../runner-protocol";
import { once } from "node:events";
import { chmod, chown, mkdir, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { addAbortSignal } from "node:stream";
import { pipeline } from "node:stream/promises";
import { askPaws, boundedBody, type PawsConnection } from "./git-relay";

type Turn = Readonly<{ runId: string; generation: number }>;

/* Security: The folder and its socket belong to the runner. Only the agent's group can reach them,
 * they read for one turn only, and close() removes both.
 */
export interface CodeHostRelay {
  open(
    turn: Turn,
    place: Readonly<{ directory: string; gid: number }>,
  ): Promise<Readonly<{ socketPath: string; close(): Promise<void> }>>;
}

const READS_AT_ONCE = 8;
const ANSWERED = /^(?:content-type|etag|link|x-ratelimit-.+)$/;

function refuse(response: ServerResponse, status: number, message: string): void {
  response
    .writeHead(status, {
      "cache-control": "no-store",
      connection: "close",
      "content-type": "application/json",
    })
    .end(JSON.stringify({ message }));
}

export function createCodeHostRelay(
  options: PawsConnection & { grant(turn: Turn): Promise<string>; timeoutMs?: number },
): CodeHostRelay {
  async function ask(
    turn: Turn,
    incoming: IncomingMessage,
    response: ServerResponse,
    signal: AbortSignal,
  ): Promise<void> {
    const body = await boundedBody(addAbortSignal(signal, incoming), CODE_HOST_READ_BODY_LIMIT);
    if (body === null) return refuse(response, 413, "The request is larger than 256 KB.");
    // Why: A grant lives at most a minute, so each request asks for its own.
    const grant = await options.grant(turn);
    signal.throwIfAborted();
    const answer = await askPaws(options, {
      method: "POST",
      path: codeHostReadPath(turn.runId),
      headers: {
        ...Object.fromEntries(codeHostReadHeaders(Object.entries(incoming.headers))),
        "x-paws-read-generation": String(turn.generation),
        "x-paws-read-method": incoming.method ?? "GET",
        "x-paws-read-path": incoming.url ?? "/",
      },
      grant,
      body,
      signal,
    });
    const passed = Object.entries(answer.headers).filter(([name]) => ANSWERED.test(name));
    response.writeHead(answer.statusCode ?? 502, {
      ...Object.fromEntries(passed),
      "cache-control": "no-store",
    });
    await pipeline(answer, response, { signal });
  }

  return {
    async open(turn, { directory, gid }) {
      const socketPath = join(directory, "api.sock");
      const stop = new AbortController();
      let reading = 0;
      const server = createServer((incoming, response) => {
        if (reading >= READS_AT_ONCE)
          return refuse(response, 429, "Too many reads at once. Try again.");
        reading++;
        const gone = new AbortController();
        response.once("close", () => gone.abort());
        const signal = AbortSignal.any([
          stop.signal,
          gone.signal,
          AbortSignal.timeout(options.timeoutMs ?? CODE_HOST_READ_MS),
        ]);
        ask(turn, incoming, response, signal)
          .catch((error: unknown) => {
            if (!stop.signal.aborted && !gone.signal.aborted)
              journalCaught(error, "runner-daemon.code-host-relay.ask", null);
            // Why: A cut-off answer must not look complete.
            if (response.headersSent) response.destroy();
            else refuse(response, 503, "Paws can't read the code host right now. Try again.");
          })
          .finally(() => {
            reading--;
          });
      });
      const close = async () => {
        if (stop.signal.aborted) return;
        stop.abort();
        if (server.listening) {
          const closed = once(server, "close");
          server.close();
          server.closeAllConnections();
          await closed;
        }
        await rm(directory, { recursive: true, force: true });
      };
      try {
        await rm(directory, { recursive: true, force: true });
        await mkdir(directory, { mode: 0o700 });
        server.listen(socketPath);
        await once(server, "listening");
        await chown(socketPath, -1, gid);
        await chmod(socketPath, 0o660);
        await chown(directory, -1, gid);
        await chmod(directory, 0o750);
      } catch (error) {
        await close();
        throw error;
      }
      return { socketPath, close };
    },
  };
}
