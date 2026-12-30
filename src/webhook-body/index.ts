export function createBodyReader({
  slots,
  maxBufferedBytes = Infinity,
}: {
  slots: number;
  maxBufferedBytes?: number;
}) {
  let reading = 0;
  let bufferedBytes = 0;
  const busy = "Webhook intake is busy. Retry shortly.";

  return async function readBody(
    request: Request,
    maxBytes: number,
    timeoutMs = 5_000,
  ): Promise<Buffer<ArrayBuffer> | Response> {
    const reject = (status: number, message: string) => {
      if (!request.body?.locked) void request.body?.cancel().catch(() => undefined);
      return new Response(message, { status, headers: { "cache-control": "no-store" } });
    };
    const length = request.headers.get("content-length");
    if (length !== null) {
      if (!/^\d+$/.test(length)) return reject(400, "Invalid webhook body length.");
      if (Number(length) > maxBytes) return reject(413, "Webhook body is too large.");
    }
    if (reading >= slots) return reject(503, busy);
    if (!request.body) return Buffer.alloc(0);
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([request.signal, deadline]);
    const reader = request.body.getReader();
    const cancel = () => void reader.cancel().catch(() => undefined);
    signal.addEventListener("abort", cancel, { once: true });
    reading++;
    let size = 0;
    try {
      const chunks: Uint8Array[] = [];
      for (;;) {
        signal.throwIfAborted();
        const next = await reader.read();
        signal.throwIfAborted();
        if (next.done) return Buffer.concat(chunks, size);
        const bytes = next.value.byteLength;
        if (size + bytes > maxBytes) return reject(413, "Webhook body is too large.");
        if (bufferedBytes + bytes > maxBufferedBytes) return reject(503, busy);
        size += bytes;
        bufferedBytes += bytes;
        chunks.push(next.value);
      }
    } catch {
      return reject(signal.aborted ? 408 : 400, "Webhook body could not be read.");
    } finally {
      bufferedBytes -= size;
      reading--;
      signal.removeEventListener("abort", cancel);
      cancel();
      reader.releaseLock();
    }
  };
}

export const readWebhookBody = createBodyReader({ slots: 4 });

export class JsonBodyError extends Error {
  constructor(
    readonly reason: "type" | "length" | "size" | "missing",
    message: string,
  ) {
    super(message);
    this.name = "JsonBodyError";
  }
}

export async function readBoundedJson(
  request: Request,
  limit: number,
  timeoutMs = 10_000,
): Promise<unknown> {
  const refuse = (reason: JsonBodyError["reason"], message: string) => {
    void request.body?.cancel().catch(() => undefined);
    return new JsonBodyError(reason, message);
  };
  if (request.headers.get("content-type")?.split(";", 1)[0]?.trim() !== "application/json")
    throw refuse("type", "JSON is required.");
  const declared = request.headers.get("content-length");
  if (declared !== null && !/^\d+$/.test(declared))
    throw refuse("length", "Request body length is invalid.");
  if (declared !== null && Number(declared) > limit)
    throw refuse("size", "Request body is too large.");
  const reader = request.body?.getReader();
  if (!reader) throw new JsonBodyError("missing", "JSON is required.");
  const timeout = AbortSignal.timeout(timeoutMs);
  const cancel = () => void reader.cancel().catch(() => undefined);
  timeout.addEventListener("abort", cancel, { once: true });
  request.signal.addEventListener("abort", cancel, { once: true });
  try {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      timeout.throwIfAborted();
      request.signal.throwIfAborted();
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > limit) throw new JsonBodyError("size", "Request body is too large.");
      chunks.push(next.value);
    }
    timeout.throwIfAborted();
    request.signal.throwIfAborted();
    return JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
  } finally {
    timeout.removeEventListener("abort", cancel);
    request.signal.removeEventListener("abort", cancel);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export function jsonResponse(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: { "cache-control": "no-store" } });
}
