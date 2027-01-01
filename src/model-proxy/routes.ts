import { z } from "zod";
import {
  agentAccountRouteSteps,
  recordAccountObservationSteps,
  type Db,
  type EndedModelCall,
} from "../db";
import { journal, journalCaught } from "../journal";
import {
  isModelCallPath,
  MODEL_CALL_BODY_LIMIT,
  MODEL_CALL_NOT_SENT_HEADER,
  runnerFailureStatus,
} from "../runner-protocol";
import { runnerGrantToken } from "../runner-repository-access";
import {
  modelAccessSteps,
  ModelAccessRefused,
  openKeySteps,
  passingProvider,
  stillRunningSteps,
  type AccessOptions,
  type ModelAccess,
  type ModelTarget,
} from "./access";
import { answerHeaders, isCompressed, keyRemover, providerHeaders } from "./answer";
import { createModelCalls, type ModelCall } from "./calls";
import { modelPath, ModelRequestRefused, readModelRequest, type ModelPath } from "./formats";

const ARRIVAL_MS = 2 * 60_000;
const SERVER_BODIES = 256 * 1024 * 1024;
const Id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
const Generation = z
  .string()
  .regex(/^[1-9]\d{0,14}$/)
  .transform(Number);
const Size = z
  .string()
  .regex(/^\d{1,15}$/)
  .transform(Number);
const Refused = z
  .string()
  .regex(/^[\w:.-]{1,64}$/)
  .nullable();
/* Invariant: The connection was never there, so the provider can't have the request. */
const NOT_CONNECTED = new Set([
  "ConnectionRefused",
  "ECONNREFUSED",
  "FailedToOpenSocket",
  "ENOTFOUND",
  "EAI_AGAIN",
]);

export type ModelProxyOptions = AccessOptions & {
  store: Db;
  serverId: string;
  now?: () => number;
  fetch?: typeof fetch;
  limits?: { arrivalMs?: number; serverBodies?: number; checkMs?: number; seenMs?: number };
};

const TYPES: Readonly<Record<number, string>> = {
  401: "authentication_error",
  403: "permission_error",
  404: "not_found_error",
  413: "request_too_large",
};

// Why: The agents read this shape in the formats of both Anthropic and OpenAI.
function answerError(status: number, message: string, sent = false): Response {
  const type = TYPES[status] ?? (status < 500 ? "invalid_request_error" : "api_error");
  const headers = new Headers({ "cache-control": "no-store" });
  if (!sent) headers.set(MODEL_CALL_NOT_SENT_HEADER, "1");
  return Response.json({ type: "error", error: { type, message } }, { status, headers });
}

class NotSent extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function asked(request: Request): { path: ModelPath; target: ModelTarget | null } | null {
  const { pathname, search } = new URL(request.url);
  if (request.method !== "POST") return null;
  const match =
    /^\/v1\/(?:runs\/([^/]+)\/([^/]+)|helpers\/([^/]+))\/model\/(.+)$/.exec(pathname) ?? [];
  const [, run, number, helper, rest] = match;
  const path = rest === undefined ? null : modelPath(rest, search);
  if (!path) return null;
  if (helper !== undefined) {
    const commandId = Id.safeParse(helper);
    return commandId.success
      ? { path, target: { kind: "helper", commandId: commandId.data } }
      : null;
  }
  const runId = Id.safeParse(run);
  const generation = Generation.safeParse(number);
  if (!runId.success || !generation.success) return null;
  const token = runnerGrantToken(request);
  const target = token && {
    ...{ kind: "run" as const, runId: runId.data, generation: generation.data, token },
  };
  return { path, target: target || null };
}

/* Security: The size is known before the first byte is kept, so runners can't fill this server's memory. */
function bodySize(request: Request): number {
  const encoding = request.headers.get("content-encoding")?.trim().toLowerCase();
  if (encoding && encoding !== "identity")
    throw new NotSent(415, "Paws takes only requests that are not compressed.");
  const size = Size.safeParse(request.headers.get("content-length"));
  if (!size.success) throw new NotSent(411, "The request names no size.");
  if (size.data > MODEL_CALL_BODY_LIMIT) throw new NotSent(413, "The request is over 32 MB.");
  return size.data;
}

async function readBody(request: Request, size: number, signal: AbortSignal, arrivalMs: number) {
  const bytes = new Uint8Array(size);
  const reader = request.body?.getReader();
  const ended = Promise.withResolvers<never>();
  ended.promise.catch(() => undefined);
  const late = setTimeout(
    () => ended.reject(new NotSent(408, "The request took too long to arrive.")),
    arrivalMs,
  );
  const stopped = () => ended.reject(signal.reason);
  signal.addEventListener("abort", stopped, { once: true });
  let length = 0;
  try {
    signal.throwIfAborted();
    for (;;) {
      const { done, value } = await Promise.race([
        reader?.read() ?? { done: true as const, value: undefined },
        ended.promise,
      ]);
      if (done) break;
      if (length + value.byteLength > size) throw new NotSent(400, "The request has another size.");
      bytes.set(value, length);
      length += value.byteLength;
    }
  } finally {
    clearTimeout(late);
    signal.removeEventListener("abort", stopped);
    void reader?.cancel().catch(() => undefined);
  }
  if (length !== size) throw new NotSent(400, "The request has another size.");
  return bytes;
}

export function createModelProxy(options: ModelProxyOptions) {
  const { store, limits = {} } = options;
  const now = options.now ?? Date.now;
  const calls = createModelCalls({
    ...{ store, serverId: options.serverId, now },
    running: (q, held, at) => stillRunningSteps(q, options, held, at),
    ...{ checkMs: limits.checkMs, seenMs: limits.seenMs },
  });
  let bodies = 0;

  /* Security: A refused request can hold the grant, and a provider's error the key, so only its kind is journaled. */
  function notSent(error: unknown): Response {
    if (error instanceof NotSent) return answerError(error.status, error.message);
    if (error instanceof ModelRequestRefused) return answerError(400, error.message);
    if (error instanceof ModelAccessRefused) journal(`model call refused: ${error.message}`);
    else journalCaught(error, "model-proxy.access", null);
    return runnerFailureStatus(error) === 503
      ? answerError(503, "Paws is busy. Try again.")
      : answerError(403, "Paws doesn't allow this model call.");
  }

  async function prepare(
    request: Request,
    runnerId: string,
    path: ModelPath,
    target: ModelTarget,
    access: ModelAccess,
    call: ModelCall,
    signal: AbortSignal,
  ) {
    const size = bodySize(request);
    if (bodies + size > (limits.serverBodies ?? SERVER_BODIES))
      throw new NotSent(503, "Paws has too many requests to pass on. Try again.");
    bodies += size;
    const release = () => {
      bodies -= size;
    };
    try {
      const bytes = await readBody(request, size, signal, limits.arrivalMs ?? ARRIVAL_MS);
      const { model, body } = readModelRequest(path.protocol, bytes, access.model);
      const provider = passingProvider(options, access.provider);
      const field = Refused.parse(provider.refused(path.protocol, body));
      if (field !== null)
        throw new ModelRequestRefused(`${provider.label} may not get \`${field}\` from this work.`);
      const key = await store.transaction((q) =>
        openKeySteps(q, options, {
          ...{ callId: call.id, runnerId, target, access, model, now: now() },
        }),
      );
      const headers = providerHeaders(
        request.headers,
        access.model === null,
        provider.keyHeaders(path.protocol, key),
      );
      signal.throwIfAborted();
      return { bytes, key, headers, release };
    } catch (error) {
      release();
      throw error;
    }
  }

  /* Invariant: The key is at fault only while it is still the saved one. A newer key was never tried. */
  async function keyRefused(access: ModelAccess, callId: string, startedAt: number) {
    await store.transaction(function* (q) {
      const saved = yield* agentAccountRouteSteps(q, access.accountId, true);
      if (saved?.revision !== access.keyRevision) return;
      yield* recordAccountObservationSteps(q, {
        ...{ bindingId: access.bindingId, source: "result", sourceId: callId },
        ...{ state: "auth_required", startedAt, observedAt: now(), now: now() },
      });
    });
  }

  async function pass(request: Request, runnerId: string, path: ModelPath, target: ModelTarget) {
    const startedAt = now();
    const { access, call } = await calls.begin(runnerId, target, path.path, (q) =>
      modelAccessSteps(q, options, runnerId, target, path.protocol),
    );
    const upstream = new AbortController();
    const signal = AbortSignal.any([request.signal, call.signal, upstream.signal]);
    const ready = await prepare(request, runnerId, path, target, access, call, signal).catch(
      (error: unknown) => {
        call.end("refused");
        return notSent(signal.aborted ? new ModelAccessRefused("The work ended.") : error);
      },
    );
    if (ready instanceof Response) return ready;
    const { bytes, key, headers, release } = ready;
    let answer: Response;
    try {
      answer = await (options.fetch ?? fetch)(`${access.address}/${path.path}${path.query}`, {
        ...{ method: "POST", headers, body: bytes, redirect: "manual", signal },
        ...{ timeout: false, decompress: false },
      });
    } catch (error) {
      const { code } = (error ?? {}) as { code?: unknown };
      const sent = signal.aborted || !NOT_CONNECTED.has(String(code));
      call.end(sent ? "unknown" : "failed");
      journal(`model call without an answer provider=${access.provider} sent=${sent}`);
      return answerError(502, "The provider could not be reached.", sent);
    } finally {
      release();
    }
    const { status } = answer;
    const unusable = (why: string) => {
      upstream.abort();
      call.end("failed", status);
      journal(`model call answer refused provider=${access.provider} reason=${why}`);
      return answerError(502, "The provider gave an answer that Paws can't pass on.", true);
    };
    if (status >= 300 && status < 400) return unusable("redirect");
    if (isCompressed(answer.headers)) return unusable("compressed");
    if (status === 401)
      await keyRefused(access, call.id, startedAt).catch((error: unknown) =>
        journalCaught(error, "model-proxy.keyRefused", null),
      );
    const ended: EndedModelCall = answer.ok ? "done" : "failed";
    const back = { status, headers: answerHeaders(answer.headers, key) };
    if (!answer.body) {
      call.end(ended, status);
      return new Response(null, back);
    }
    const stream = { body: answer.body, key, call, ended, status, signal, upstream };
    return new Response(passedBack(stream), back);
  }

  return {
    /* Invariant: Null for every address that is not a model call. */
    async fetch(request: Request, runnerId: string): Promise<Response | null> {
      if (!isModelCallPath(new URL(request.url).pathname)) return null;
      const found = asked(request);
      if (!found) return answerError(404, "Paws passes no such request on.");
      if (!found.target) return answerError(401, "The run's grant is missing.");
      return pass(request, runnerId, found.path, found.target).catch(notSent);
    },
    stop: calls.stop,
  };
}
export type ModelProxy = ReturnType<typeof createModelProxy>;

// Invariant: One piece at a time, read only when the runner takes it, so a long answer stays small here.
function passedBack(stream: {
  body: ReadableStream<Uint8Array>;
  key: string;
  call: ModelCall;
  ended: EndedModelCall;
  status: number;
  signal: AbortSignal;
  upstream: AbortController;
}): ReadableStream<Uint8Array> {
  const { call, status, signal, upstream } = stream;
  const reader = stream.body.getReader();
  const remover = keyRemover(stream.key);
  // Why: A runner that stopped reading asks for no piece, and its call must end too.
  const cut = () => call.end("cut", status);
  signal.addEventListener("abort", cut, { once: true });
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            signal.throwIfAborted();
            const piece = done ? remover.rest() : remover.push(value);
            if (piece.byteLength > 0) controller.enqueue(piece);
            if (done) {
              call.end(stream.ended, status);
              return controller.close();
            }
            if (piece.byteLength > 0) return;
          }
        } catch {
          cut();
          // Security: The provider's own error can name the address or repeat what was sent.
          controller.error(new Error("The model's answer was cut."));
        }
      },
      cancel() {
        cut();
        upstream.abort();
      },
    },
    { highWaterMark: 0 },
  );
}
