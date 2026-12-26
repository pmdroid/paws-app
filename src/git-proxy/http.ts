import type { GitAccess, HostAnswer, RepositoryId } from "../core";
import { journal, journalCaught } from "../journal";
import type { RepositorySource } from "../local-repositories";
import { HelperFencedError } from "../runner-helpers";
import { GIT_READ_BODY_LIMIT, runnerFailureStatus, type GitReadTarget } from "../runner-protocol";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { readCopy, refsPreamble } from "./copy";

// Invariant: The two steps of a clone or a fetch. A push has no step here.
export type GitReadStep = "refs" | "objects";

// Security: Every "no" a runner can get. No answer names the host.
export type GitReadRefusal =
  | Readonly<{ status: 403; error: "Runner repository access is denied." }>
  | Readonly<{ status: 409; error: "Runner work is fenced."; code: "fenced" }>
  | Readonly<{ status: 503; error: "The repository is unavailable. Try again." }>;

export type FindRepositorySource = (
  repository: RepositoryId,
  options: Readonly<{ signal: AbortSignal }>,
) => Promise<HostAnswer<RepositorySource>>;

export interface GitProxy {
  read(target: GitReadTarget, step: GitReadStep, request: Request): Promise<Response>;
}

const REFUSALS: Readonly<Record<GitReadRefusal["status"], GitReadRefusal>> = {
  403: { status: 403, error: "Runner repository access is denied." },
  409: { status: 409, error: "Runner work is fenced.", code: "fenced" },
  503: { status: 503, error: "The repository is unavailable. Try again." },
};

const STEPS = {
  refs: {
    path: "/info/refs",
    query: "?service=git-upload-pack",
    answer: "application/x-git-upload-pack-advertisement",
  },
  objects: {
    path: "/git-upload-pack",
    query: "",
    answer: "application/x-git-upload-pack-result",
  },
} as const;

const HOST_ANSWER_MS = 60_000;
const HOST_REDIRECTS = 3;
const unpack = promisify(gunzip);

type Body = Readonly<{ bytes: Uint8Array<ArrayBuffer>; packed: boolean }>;

class HostFailure extends Error {
  constructor(
    readonly reason: string,
    readonly status: 403 | 503 = 503,
  ) {
    super(reason);
  }
}

const noStore = { "cache-control": "no-store" };

export function refuse(status: GitReadRefusal["status"]): Response {
  const { status: _, ...body } = REFUSALS[status];
  return Response.json(body, { status, headers: noStore });
}

/* Security: An error from the host or its sign-in can hold an address or a token. Only its code
 * or name reaches the journal.
 */
function faultReason(error: unknown): string {
  if (error instanceof HostFailure) return error.reason;
  const { code, name } = (error ?? {}) as { code?: unknown; name?: unknown };
  const known = [code, name].find((part) => typeof part === "string" && /^\w{1,64}$/.test(part));
  return typeof known === "string" ? known : "unknown";
}

async function objectsRequest(request: Request): Promise<Body | Response> {
  const tooLarge = () =>
    Response.json({ error: "The Git request is too large." }, { status: 413, headers: noStore });
  if (request.headers.get("content-type") !== "application/x-git-upload-pack-request")
    return refuse(403);
  const encoding = request.headers.get("content-encoding");
  if (encoding !== null && encoding !== "gzip") return refuse(403);
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength > GIT_READ_BODY_LIMIT) return tooLarge();
  if (encoding === null) return { bytes, packed: false };
  try {
    await unpack(bytes, { maxOutputLength: GIT_READ_BODY_LIMIT });
  } catch (error) {
    journalCaught(error, "git-proxy.objectsRequest.unpack", null);
    return (error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE"
      ? tooLarge()
      : refuse(403);
  }
  return { bytes, packed: true };
}

// Security: The token goes over an open connection only to this computer.
function hostUrl(access: GitAccess, step: GitReadStep): URL {
  const url = new URL(`${access.url.replace(/\/+$/, "")}${STEPS[step].path}${STEPS[step].query}`);
  const local = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && (local || !access.signIn)))
    throw new HostFailure("address_unsupported");
  return url;
}

function redirectTarget(from: URL, response: Response, step: GitReadStep): URL {
  const location = response.headers.get("location");
  const to = location === null ? null : URL.parse(location, from.href);
  if (!to) throw new HostFailure("redirect_invalid");
  // Security: Another host must not get the token, and `https` must not become `http`.
  if (to.origin !== from.origin) throw new HostFailure("redirect_other_host", 403);
  if (!to.pathname.endsWith(STEPS[step].path)) throw new HostFailure("redirect_invalid");
  return to;
}

async function askHost(
  access: GitAccess,
  step: GitReadStep,
  body: Body | null,
  version: string | null,
  signal: AbortSignal,
): Promise<ReadableStream<Uint8Array>> {
  const { signIn } = access;
  const headers = {
    accept: STEPS[step].answer,
    "accept-encoding": "identity",
    "user-agent": "git/2 (paws)",
    ...(version === null ? {} : { "git-protocol": version }),
    ...(signIn && {
      authorization: `Basic ${Buffer.from(`${signIn.username}:${signIn.token}`).toString("base64")}`,
    }),
    ...(body && { "content-type": "application/x-git-upload-pack-request" }),
    ...(body?.packed ? { "content-encoding": "gzip" } : {}),
  };
  let url: URL = hostUrl(access, step);
  for (let redirects = 0; redirects <= HOST_REDIRECTS; redirects++) {
    // Why: Bun ends a request after five silent minutes unless `timeout` is off.
    const response = await fetch(url.href, {
      method: body ? "POST" : "GET",
      headers,
      redirect: "manual",
      signal,
      timeout: false,
      ...(body && { body: body.bytes }),
    });
    if (response.status >= 300 && response.status < 400) {
      url = redirectTarget(url, response, step);
      continue;
    }
    if (response.status !== 200) throw new HostFailure(`status_${response.status}`);
    if (response.headers.get("content-type") !== STEPS[step].answer || !response.body)
      throw new HostFailure("answer_invalid");
    return response.body;
  }
  throw new HostFailure("redirect_limit");
}

async function askCopy(
  copy: string,
  body: Body | null,
  version: string | null,
  signal: AbortSignal,
): Promise<ReadableStream<Uint8Array>> {
  const { answer, exited } = readCopy(copy, body, version, signal);
  const reader = answer.getReader();
  const next = async () => {
    const chunk = await reader.read();
    if (!chunk.done) return chunk.value;
    const code = await exited;
    if (code !== 0) throw new HostFailure(`copy_exit_${code}`);
    return null;
  };
  // Why: The first bytes show that Git could read the copy, while a refusal can still be sent.
  const first = await next();
  if (first === null) throw new HostFailure("copy_empty");
  let start: Uint8Array | null = body ? first : Buffer.concat([refsPreamble(version), first]);
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const chunk = start ?? (await next());
        start = null;
        if (chunk === null) controller.close();
        else controller.enqueue(chunk);
      },
    },
    { highWaterMark: 0 },
  );
}

export function createGitProxy(options: {
  authorize(target: GitReadTarget, request: Request): Promise<RepositoryId | null>;
  source: FindRepositorySource;
  hostAnswerMs?: number;
}): GitProxy {
  async function authorized(target: GitReadTarget, request: Request) {
    try {
      return (await options.authorize(target, request)) ?? refuse(403);
    } catch (error) {
      journalCaught(error, "git-proxy.authorize", null);
      return refuse(error instanceof HelperFencedError ? 409 : runnerFailureStatus(error));
    }
  }
  return {
    async read(target, step, request) {
      const repository = await authorized(target, request);
      if (repository instanceof Response) return repository;
      const body = step === "objects" ? await objectsRequest(request) : null;
      if (body instanceof Response) return body;
      const failed = (error: unknown) => {
        const reason = faultReason(error);
        journal(`git-read failed repository=${repository} step=${step} reason=${reason}`);
      };
      const stop = new AbortController();
      const signal = AbortSignal.any([request.signal, stop.signal]);
      const late = setTimeout(
        () => stop.abort(new HostFailure("no_answer")),
        options.hostAnswerMs ?? HOST_ANSWER_MS,
      );
      try {
        const source = await options.source(repository, { signal });
        if (source.state !== "ready")
          throw new HostFailure(`access_${source.state}`, source.state === "refused" ? 403 : 503);
        // Why: The host's sign-in takes time, and the work can end meanwhile.
        const current = await authorized(target, request);
        if (current instanceof Response) return current;
        if (current !== repository) return refuse(403);
        const asked = request.headers.get("git-protocol");
        const version = asked !== null && /^[\w=:.-]{1,64}$/.test(asked) ? asked : null;
        const answer =
          source.value.kind === "copy"
            ? await askCopy(source.value.path, body, version, signal)
            : await askHost(source.value.access, step, body, version, signal);
        return new Response(relay(answer, stop, failed), {
          headers: { "content-type": STEPS[step].answer, ...noStore },
        });
      } catch (error) {
        stop.abort();
        failed(error);
        return refuse(error instanceof HostFailure ? error.status : 503);
      } finally {
        clearTimeout(late);
      }
    },
  };
}

// Invariant: One chunk at a time, read only when the runner takes it, so a big clone stays small here.
function relay(
  body: ReadableStream<Uint8Array>,
  stop: AbortController,
  failed: (error: unknown) => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const chunk = await reader.read();
          if (chunk.done) controller.close();
          else controller.enqueue(chunk.value);
        } catch (error) {
          failed(error);
          controller.error(new Error("The repository host stopped answering."));
        }
      },
      cancel: () => stop.abort(),
    },
    { highWaterMark: 0 },
  );
}
