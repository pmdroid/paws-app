import { parse } from "graphql";
import { z } from "zod";
import type { HostAnswer, HostReadRequest } from "../../../../src/plugins/api";
import { redact } from "../git";
import { GitHubNetworkError } from "../host-fault";
import { defaultRecorder } from "../runtime";
import type { TokenSignIn } from "./auth/types";
import { githubCallerFor, observeGitHubCall, observeGitHubRemaining } from "./call-metrics";

const API = "https://api.github.com";
const REQUEST_LIMIT = 256 * 1024;
const ANSWER_LIMIT = 20 * 1024 * 1024;
const TOTAL_MS = 60_000;
const RENEW_MS = 5 * 60_000;
const REDIRECTS = 3;
const ASKED = ["accept", "content-type", "x-github-api-version", "if-none-match"];
const ANSWERED = /^(?:content-type|etag|link|x-ratelimit-.+)$/;

type AgentRead = Readonly<{
  method: "GET" | "HEAD" | "POST";
  url: URL;
  headers: Record<string, string>;
  body?: string;
}>;
type Account = Readonly<{
  signIn(purpose: "agent_read"): Promise<TokenSignIn>;
  connection?(): Promise<string>;
}>;

const refused = (message: string) => ({ state: "refused", message }) as const;
const documentSchema = z.object({
  query: z.string(),
  variables: z.record(z.string(), z.unknown()).nullish(),
  operationName: z.string().nullish(),
});

/* Security: The token can't write either. GitHub gets only the fields that were checked, so it can't
 * read another operation out of the same bytes.
 */
function graphqlRead(body: Uint8Array | null): string | ReturnType<typeof refused> {
  let asked: z.infer<typeof documentSchema>;
  let operations: string[];
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(body ?? new Uint8Array());
    asked = documentSchema.parse(JSON.parse(text));
    operations = parse(asked.query, { noLocation: true }).definitions.flatMap((definition) =>
      definition.kind === "OperationDefinition" &&
      (!asked.operationName || definition.name?.value === asked.operationName)
        ? [definition.operation]
        : [],
    );
    if (operations.length === 0) throw new Error("No operation would run.");
  } catch {
    return refused("Paws can't read this GraphQL request.");
  }
  return operations.every((operation) => operation === "query")
    ? JSON.stringify(asked)
    : refused("Paws lets the agent read GitHub, not change it. Only GraphQL queries are allowed.");
}

export function checkedAgentRead(asked: HostReadRequest): HostAnswer<AgentRead> {
  if ((asked.body?.byteLength ?? 0) > REQUEST_LIMIT)
    return refused("The request is larger than 256 KB.");
  const url = asked.path.startsWith("/") ? URL.parse(`${API}${asked.path}`) : null;
  if (!url) return refused("The address of this request isn't valid.");
  const { method } = asked;
  const headers = Object.fromEntries(
    ASKED.flatMap((name) => {
      const value = asked.headers.get(name);
      return value === null ? [] : [[name, value]];
    }),
  );
  if (method === "GET" || method === "HEAD")
    return { state: "ready", value: { method, url, headers } };
  if (method !== "POST" || url.pathname !== "/graphql")
    return refused("Paws lets the agent read GitHub, not change it.");
  // Security: Only the body is checked, so a query in the address must not reach GitHub.
  if (url.search !== "")
    return refused("Paws takes a GraphQL request only in its body, not in its address.");
  const body = graphqlRead(asked.body);
  if (typeof body !== "string") return body;
  return {
    state: "ready",
    value: { method, url, headers: { ...headers, "content-type": "application/json" }, body },
  };
}

// Invariant: An answer over the limit breaks off with an error, so it never looks complete.
function limited(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  let size = 0;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        size += chunk.byteLength;
        if (size > ANSWER_LIMIT) throw new Error("GitHub's answer is larger than 20 MB.");
        controller.enqueue(chunk);
      },
    }),
  );
}

function redirectOf(response: Response, from: URL): URL | null {
  const location = response.headers.get("location");
  if (response.status < 300 || response.status > 399 || location === null) return null;
  const to = URL.parse(location, from.href);
  if (to?.protocol !== "https:" || from.origin !== API)
    throw new Error("GitHub redirected to an address that Paws doesn't follow.");
  return to;
}

// Security: The storage behind a job log gets neither the token nor the agent's headers.
async function askGitHub(read: AgentRead, token: string, signal: AbortSignal): Promise<Response> {
  let url = read.url;
  for (let redirects = 0; redirects <= REDIRECTS; redirects++) {
    const response = await fetch(url.href, {
      method: read.method,
      headers: {
        "user-agent": "paws",
        ...(url.origin === API ? { ...read.headers, authorization: `Bearer ${token}` } : {}),
      },
      ...(read.body === undefined ? {} : { body: read.body }),
      redirect: "manual",
      signal,
    });
    if (url.origin === API) observeGitHubRemaining(defaultRecorder, response.headers, token);
    const next = read.method === "POST" ? null : redirectOf(response, url);
    if (next === null) return response;
    await response.body?.cancel();
    url = next;
  }
  throw new Error("GitHub redirected too often.");
}

async function passedOn(response: Response, token: string): Promise<Response> {
  const headers = new Headers();
  for (const [name, value] of response.headers) if (ANSWERED.test(name)) headers.set(name, value);
  const init = { status: response.status, headers };
  if (!response.body || [204, 205, 304].includes(response.status)) return new Response(null, init);
  const body = limited(response.body);
  if (response.ok) return new Response(body, init);
  // Security: An error can repeat what was sent.
  const text = await new Response(body).text();
  return new Response(redact(token, text), init);
}

function before<T>(signal: AbortSignal, work: T | Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const stopped = () => reject(new GitHubNetworkError(signal.reason));
    if (signal.aborted) stopped();
    signal.addEventListener("abort", stopped, { once: true });
    void Promise.resolve(work)
      .finally(() => signal.removeEventListener("abort", stopped))
      .then(resolve, reject);
  });
}

export function createAgentRead(now: () => number) {
  const tokens = new Map<string, TokenSignIn>();
  const asking = new Map<string, Promise<TokenSignIn>>();

  function signedIn(key: string, account: Account): TokenSignIn | Promise<TokenSignIn> {
    for (const [stored, { expiresAt }] of tokens)
      if (expiresAt - now() <= RENEW_MS) tokens.delete(stored);
    const known = tokens.get(key) ?? asking.get(key);
    if (known) return known;
    const asked = account
      .signIn("agent_read")
      .then((signIn) => {
        tokens.set(key, signIn);
        return signIn;
      })
      .finally(() => asking.delete(key));
    asking.set(key, asked);
    return asked;
  }

  return async (
    repository: string,
    account: Account,
    read: AgentRead,
    caller: AbortSignal | undefined,
  ): Promise<Response> => {
    const signal = AbortSignal.any([
      AbortSignal.timeout(TOTAL_MS),
      ...(caller === undefined ? [] : [caller]),
    ]);
    const key = `${repository} ${await before(signal, account.connection?.() ?? "")}`;
    const { token } = await before(signal, signedIn(key, account));
    const started = performance.now();
    const call = {
      caller: githubCallerFor(read.url.pathname),
      token,
      resource: read.method === "POST" ? "graphql" : "core",
    };
    try {
      const response = await askGitHub(read, token, signal);
      const limits =
        response.status === 429 || response.headers.get("x-ratelimit-remaining") === "0";
      observeGitHubCall(defaultRecorder, call, started, response.status, !response.ok && limits);
      if (response.status === 401) {
        await response.body?.cancel();
        tokens.delete(key);
        throw new Error("GitHub refused Paws' sign-in. Try again.");
      }
      return await passedOn(response, token);
    } catch (error) {
      caller?.throwIfAborted();
      throw new GitHubNetworkError(error, token);
    }
  };
}
