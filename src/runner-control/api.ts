import { journalCaught } from "../journal";
import {
  CLOSEOUT_LIVE_OUTPUT_MAX_BYTES,
  CODE_HOST_READ_BODY_LIMIT,
  GIT_READ_BODY_LIMIT,
  isCodeHostReadPath,
  isGitReadPath,
  isModelCallPath,
  MODEL_CALL_BODY_LIMIT,
  RunnerAccessTokenSchema,
  RUNNER_ANSWER_HEADER,
  RUNNER_IDENTITY_REJECTED,
  RUNNER_REVOKED_FENCED,
  RUNNER_TOKEN_HEADER,
} from "../runner-protocol";
import { workspaceTokenHash } from "../workspace";

export type RunnerRequestLabels = { route: string; method: string; status_class: string };

/* Why: Bun closes a connection after a few silent seconds. The handler lifts that for a runner it knows and applies its own limits. */
export type ConnectionTimeout = (seconds: number) => void;

export type RunnerApi = {
  /* Security: `plain` is true only from an http enrollment address; every other caller takes runners over HTTPS alone. */
  fetch(request: Request, timeout?: ConnectionTimeout, plain?: boolean): Promise<Response>;
  /* Security: Ends the runner's open requests at once. The runner must already be revoked. */
  disconnect(runnerId: string): void;
  /* Security: Ends open requests of every runner that may no longer connect, without waiting for the next check. */
  endRevoked(): Promise<void>;
  stop(): Promise<void>;
};

const IDLE_CONNECTION_SECONDS = 10;
const UNKNOWN_LOGGED_EVERY_MS = 60_000;
const SLOW_MS = 5_000;

type EndReason = "revoked" | "idle" | "closed" | "stopped";

class RequestEnded extends Error {
  override readonly name = "RequestEnded";
  constructor(readonly reason: EndReason) {
    super(`Runner request ended: ${reason}`);
  }
}

export function createRunnerApi<Runner extends { id: string }>(options: {
  authorize(tokenHash: string): Promise<Runner | null>;
  /* Security: Asked every second while requests are open, so a deleted VM or a removed member ends them too. */
  connectable(runnerIds: readonly string[]): Promise<ReadonlySet<string>>;
  route(request: Request, runner: Runner): Promise<Response>;
  now?: () => number;
  log?: (line: string) => void;
  takeLogDetail?: (response: Response) => string;
  observe?: (labels: RunnerRequestLabels, elapsedMs: number) => void;
  idleMs?: { request: number; gitRead: number };
  checkMs?: number;
}): RunnerApi {
  const idleMs = options.idleMs ?? { request: 45_000, gitRead: 10 * 60_000 };
  const now = options.now ?? Date.now;
  const log = options.log ?? console.warn;
  const open = new Map<string, Set<AbortController>>();
  const revoked = new Set<string>();
  const pending = new Set<Promise<void>>();
  let unknownLoggedAt = -Infinity;
  let stopped = false;
  let checking = false;

  function end(runnerId: string, reason: EndReason) {
    for (const request of open.get(runnerId) ?? []) request.abort(new RequestEnded(reason));
  }
  async function endUnconnectable() {
    if (checking || open.size === 0) return;
    checking = true;
    try {
      const ids = [...open.keys()];
      const connectable = await options.connectable(ids);
      for (const id of ids) if (!connectable.has(id)) end(id, "revoked");
    } finally {
      checking = false;
    }
  }
  const checkFailed = (error: unknown) => {
    journalCaught(error, "runner-api.endUnconnectable", null);
  };
  const timer = setInterval(
    () => void endUnconnectable().catch(checkFailed),
    options.checkMs ?? 1_000,
  );
  timer.unref();

  function record(
    request: Request,
    started: number,
    status: number,
    known: boolean,
    detail: string,
  ) {
    const elapsed = now() - started;
    const path = new URL(request.url).pathname;
    options.observe?.(
      {
        route: known ? runnerRouteName(path) : "other",
        method: known ? request.method : "other",
        status_class: `${Math.floor(status / 100)}xx`,
      },
      elapsed,
    );
    // Why: A model often answers for minutes, so a long call says nothing.
    if (status < 500 && status !== 403 && (elapsed < SLOW_MS || isModelCallPath(path))) return;
    // Security: Anyone can reach this address, so requests without a valid token can't fill the log.
    if (!known) {
      if (now() - unknownLoggedAt < UNKNOWN_LOGGED_EVERY_MS) return;
      unknownLoggedAt = now();
    }
    log(
      `Runner request ${request.method} ${path.slice(0, 256)} answered ${status} in ${elapsed} ms${detail}`,
    );
  }

  async function handle(request: Request, timeout: ConnectionTimeout, runner: Runner) {
    const started = now();
    const controller = new AbortController();
    const { signal } = controller;
    const requests = open.get(runner.id) ?? new Set();
    open.set(runner.id, requests.add(controller));
    const path = new URL(request.url).pathname;
    const idle = setTimeout(() => controller.abort(new RequestEnded("idle")), idleMs.request);
    const ended = new Promise<never>((_, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
    );
    ended.catch(() => undefined);
    const clientClosed = () => controller.abort(new RequestEnded("closed"));
    request.signal.addEventListener("abort", clientClosed, { once: true });
    const finished = Promise.withResolvers<void>();
    pending.add(finished.promise);
    let done = false;
    const finish = (status: number, detail = "") => {
      if (done) return;
      done = true;
      clearTimeout(idle);
      clearTimeout(gitIdle);
      request.signal.removeEventListener("abort", clientClosed);
      requests.delete(controller);
      if (requests.size === 0 && open.get(runner.id) === requests) open.delete(runner.id);
      timeout(IDLE_CONNECTION_SECONDS);
      pending.delete(finished.promise);
      finished.resolve();
      record(request, started, status, true, detail);
    };
    let gitIdle: Timer | undefined;
    const active = () => (gitIdle ?? idle).refresh();
    const answered = (response: Response, detail = "") => {
      finish(response.status, detail);
      return response;
    };
    timeout(0);
    let result: Response | undefined;
    try {
      if (revoked.has(runner.id)) end(runner.id, "revoked");
      signal.throwIfAborted();
      // Why: The model proxy reads the body itself. It counts the memory for it before the first byte is kept.
      const modelCall = isModelCallPath(path);
      const body = modelCall
        ? request.body
        : await readBody(request, bodyLimit(request.method, path), ended, active);
      if (body === null && !modelCall) return answered(refusal(413));
      // Why: A host can stay silent for minutes while it packs a big repository or answers a read, and a model while it thinks.
      if (isGitReadPath(path) || isCodeHostReadPath(path) || modelCall) {
        clearTimeout(idle);
        gitIdle = setTimeout(() => controller.abort(new RequestEnded("idle")), idleMs.gitRead);
      }
      active();
      const routed = options.route(inner(request, body, signal), runner);
      void routed.then(
        (response) => {
          if (signal.aborted && !response.body?.locked)
            void response.body?.cancel().catch(() => undefined);
        },
        () => undefined,
      );
      result = await Promise.race([routed, ended]);
      signal.throwIfAborted();
      const detail = options.takeLogDetail?.(result) ?? "";
      if (!result.body) return answered(new Response(null, result), detail);
      active();
      const { status } = result;
      return new Response(
        relayed(result.body, signal, active, () => finish(status, detail)),
        { status, statusText: result.statusText, headers: result.headers },
      );
    } catch (error) {
      controller.abort(error);
      const reason = error instanceof RequestEnded ? error.reason : null;
      if (reason !== "revoked") journalCaught(error, "runner-api.handle", null);
      return answered(reason === "revoked" ? identityRefusal(true) : refusal(503));
    }
  }

  async function respond(request: Request, timeout: ConnectionTimeout, plain: boolean) {
    const started = now();
    const unknown = (response: Response) => {
      record(request, started, response.status, false, "");
      return response;
    };
    if (stopped) return unknown(refusal(503));
    if (!plain && new URL(request.url).protocol !== "https:") return unknown(refusal(400));
    const token = RunnerAccessTokenSchema.safeParse(request.headers.get(RUNNER_TOKEN_HEADER));
    if (!token.success) return unknown(identityRefusal(false));
    let runner: Runner | null;
    try {
      runner = await options.authorize(workspaceTokenHash(token.data));
    } catch (error) {
      journalCaught(error, "runner-api.authorize", null);
      return unknown(refusal(503));
    }
    if (!runner) return unknown(identityRefusal(false));
    return stopped ? unknown(refusal(503)) : handle(request, timeout, runner);
  }

  return {
    async fetch(request, timeout = () => undefined, plain = false) {
      const response = await respond(request, timeout, plain);
      response.headers.set(RUNNER_ANSWER_HEADER, "1");
      return response;
    },
    disconnect(runnerId) {
      revoked.add(runnerId);
      end(runnerId, "revoked");
    },
    endRevoked: () => endUnconnectable().catch(checkFailed),
    async stop() {
      stopped = true;
      clearInterval(timer);
      for (const id of [...open.keys()]) end(id, "stopped");
      await Promise.all(pending);
    },
  };
}

/* Security: The routes get neither the token nor a cookie, so nothing behind this point can log or return them. */
function inner(
  request: Request,
  body: Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array> | null,
  signal: AbortSignal,
): Request {
  const { pathname, search } = new URL(request.url);
  const headers = new Headers(request.headers);
  headers.delete(RUNNER_TOKEN_HEADER);
  headers.delete("cookie");
  return new Request(`https://paws-runner.invalid${pathname}${search}`, {
    method: request.method,
    headers,
    signal,
    ...(body instanceof Uint8Array && body.byteLength === 0 ? {} : { body }),
  });
}

async function readBody(
  request: Request,
  limit: number,
  ended: Promise<never>,
  active: () => void,
): Promise<Uint8Array<ArrayBuffer> | null> {
  if (Number(request.headers.get("content-length") ?? 0) > limit) return null;
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await Promise.race([reader.read(), ended]);
      if (done) return new Uint8Array(Buffer.concat(chunks));
      active();
      size += value.byteLength;
      if (size > limit) return null;
      chunks.push(value);
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

function relayed(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  active: () => void,
  finish: () => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const cancel = async () => {
    finish();
    await reader.cancel();
  };
  const cancelFailed = (error: unknown) => {
    journalCaught(error, "runner-api.relayed.cancel", null);
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      signal.addEventListener(
        "abort",
        () => {
          controller.error(signal.reason);
          void cancel().catch(cancelFailed);
        },
        { once: true },
      );
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (signal.aborted) return;
        active();
        if (!done) return controller.enqueue(value);
        finish();
        controller.close();
      } catch (error) {
        if (signal.aborted) return;
        journalCaught(error, "runner-api.relayed.read", null);
        finish();
        controller.error(error);
      }
    },
    cancel: () => cancel().catch(cancelFailed),
  });
}

function identityRefusal(revoked: boolean): Response {
  return Response.json(
    revoked
      ? { error: RUNNER_REVOKED_FENCED, code: "fenced" }
      : { error: RUNNER_IDENTITY_REJECTED },
    { status: 403, headers: { "cache-control": "no-store", connection: "close" } },
  );
}

function refusal(status: number): Response {
  return new Response(null, {
    status,
    headers: { "cache-control": "no-store", connection: "close" },
  });
}

function runnerRouteName(path: string): string {
  const parts = path.split("/");
  if (parts[0] !== "" || parts[1] !== "v1" || !parts[2]) return "other";
  if (isGitReadPath(path)) {
    const step = ["/info/refs", "/git-upload-pack"].find((end) => path.endsWith(end)) ?? "/other";
    return `/v1/${parts[2]}/:id/git${step}`;
  }
  if (isModelCallPath(path)) return `/v1/${parts[2]}/:id/model`;
  return parts
    .slice(0, 6)
    .map((part, index) => (index === 3 ? ":id" : part))
    .join("/");
}

export const RUNNER_BODY_LIMIT = Math.max(
  GIT_READ_BODY_LIMIT,
  MODEL_CALL_BODY_LIMIT,
  6 * CLOSEOUT_LIVE_OUTPUT_MAX_BYTES + 32_768,
);

function bodyLimit(method: string, path: string): number {
  if (method === "POST" && path === "/v1/events")
    return 6 * CLOSEOUT_LIVE_OUTPUT_MAX_BYTES + 32_768;
  if (method === "POST" && /^\/v1\/repository-commands\/[^/]+\/result$/.test(path))
    return 1_200_000;
  if (method === "POST" && isGitReadPath(path)) return GIT_READ_BODY_LIMIT;
  if (isCodeHostReadPath(path)) return CODE_HOST_READ_BODY_LIMIT;
  return 1_048_576;
}
