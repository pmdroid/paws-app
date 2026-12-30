import { validInferenceHelpers, type HelperPost, type HelperReply } from "../core";
import type { Q } from "../db";

export type Provider = NonNullable<Q["inference"]>["providers"][number];
export const INDEX_DIMENSIONS = 1536;

export function capabilities(provider: Provider) {
  const { helpers, endpoints } = provider;
  return helpers && validInferenceHelpers(endpoints, helpers) ? helpers : undefined;
}

export function textRoute(provider: Provider, offered?: readonly string[]) {
  const route = capabilities(provider)?.text.find(
    ({ format }) => !offered || offered.includes(format),
  );
  return route && { url: provider.endpoints[route.format]! + route.path, generate: route.generate };
}

export function embeddingRoute(provider: Provider) {
  const route = capabilities(provider)?.embeddings;
  if (!route) return undefined;
  const models = route.models
    .filter(({ dimensions }) => dimensions === INDEX_DIMENSIONS)
    .map(({ id }) => id);
  return models.length
    ? { models, url: provider.endpoints[route.format]! + route.path, embed: route.embed }
    : undefined;
}

const MAX_BODY = 2 * 1024 * 1024;

/* Security: The destination, deadline and authentication are fixed by Paws. A plugin can't
 * keep the transport for later or redirect a workspace key. Only a 401 on the same body
 * permits another form of authentication. */
export async function invoke<T>(
  url: string,
  key: string,
  signal: AbortSignal,
  send: typeof fetch = fetch,
  run: (post: HelperPost) => Promise<HelperReply<T>>,
): Promise<HelperReply<T>> {
  if (!key.trim()) throw new Error("A workspace API key is required.");
  let active = true;
  let sent = false;
  let retry: string | undefined;
  const post: HelperPost = async (body, auth, extra = {}) => {
    signal.throwIfAborted();
    if (
      !active ||
      (sent && (retry !== body || auth !== "bearer")) ||
      typeof body !== "string" ||
      Buffer.byteLength(body) > MAX_BODY ||
      (auth !== "x-api-key" && auth !== "bearer")
    )
      throw new Error("Helper request refused.");
    sent = true;
    retry = undefined;
    const headers = new Headers({ "content-type": "application/json" });
    for (const [name, value] of Object.entries(extra))
      if (/^[a-z0-9]+-(version|beta)$/.test(name) && value.length < 1024) headers.set(name, value);
    if (auth === "bearer") headers.set("authorization", "Bearer " + key);
    else headers.set("x-api-key", key);
    const response = await send(url, { method: "POST", redirect: "error", headers, body, signal });
    if (response.status === 401 && auth === "x-api-key") retry = body;
    if (
      response.redirected ||
      (response.status >= 300 && response.status < 400) ||
      Number(response.headers.get("content-length")) > MAX_BODY
    ) {
      await response.body?.cancel();
      throw new Error("Unexpected helper reply.");
    }
    if (!response.body) return response;
    let size = 0;
    const bounded = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(bytes, controller) {
          size += bytes.length;
          if (size > MAX_BODY) throw new Error("Helper reply is too large.");
          controller.enqueue(bytes);
        },
      }),
    );
    return new Response(bounded, { status: response.status, headers: response.headers });
  };
  const stopped = Promise.withResolvers<never>();
  const stop = () => stopped.reject(new Error("Interrupted helper request."));
  try {
    signal.throwIfAborted();
    signal.addEventListener("abort", stop, { once: true });
    return await Promise.race([run(post), stopped.promise]);
  } finally {
    active = false;
    signal.removeEventListener("abort", stop);
  }
}
