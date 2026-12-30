import { expect, test } from "bun:test";
import { createBodyReader, readWebhookBody } from ".";

test("empty and populated bodies can be passed directly to a Response", async () => {
  for (const body of [undefined, "京都"]) {
    const request = new Request("https://paws.example", { method: "POST", body });
    const result = await readWebhookBody(request, 1024);
    if (result instanceof Response) throw new Error(await result.text());
    const bytes: Buffer<ArrayBuffer> = result;
    expect(bytes.buffer).toBeInstanceOf(ArrayBuffer);
    expect(await new Response(bytes).text()).toBe(body ?? "");
  }
});

function pendingBody(signal?: AbortSignal) {
  let cancelled = false;
  const request = new Request("https://paws.example/webhooks/github", {
    method: "POST",
    ...(signal ? { signal } : {}),
    body: new ReadableStream<Uint8Array>(
      {
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    ),
  });
  return { request, cancelled: () => cancelled };
}

test("a stalled webhook body times out and cancels the stream", async () => {
  const body = pendingBody();
  const response = await readWebhookBody(body.request, 1024, 10);
  expect(response).toBeInstanceOf(Response);
  expect((response as Response).status).toBe(408);
  expect(body.cancelled()).toBe(true);
});

test("disconnecting the caller cancels a pending webhook body", async () => {
  const controller = new AbortController();
  const body = pendingBody(controller.signal);
  const result = readWebhookBody(body.request, 1024);
  controller.abort();
  expect(((await result) as Response).status).toBe(408);
  expect(body.cancelled()).toBe(true);
});

test("the shared webhook reader bounds concurrent input and recovers after cancellation", async () => {
  const controllers = Array.from({ length: 4 }, () => new AbortController());
  const bodies = controllers.map((controller) => pendingBody(controller.signal));
  const pending = bodies.map((body) => readWebhookBody(body.request, 1024));
  try {
    const fifth = pendingBody();
    expect(((await readWebhookBody(fifth.request, 1024)) as Response).status).toBe(503);
    expect(fifth.cancelled()).toBe(true);
  } finally {
    for (const controller of controllers) controller.abort();
    await Promise.all(pending);
  }
  expect(bodies.every((body) => body.cancelled())).toBe(true);
  const result = await readWebhookBody(
    new Request("https://paws.example/webhooks/github", { method: "POST", body: "京都" }),
    1024,
  );
  expect(Buffer.isBuffer(result)).toBe(true);
  expect(result.toString()).toBe("京都");
});

test("malformed declared lengths are rejected without consuming input", async () => {
  for (const length of ["-1", "1.5", "unknown"]) {
    const body = pendingBody();
    body.request.headers.set("content-length", length);
    expect(((await readWebhookBody(body.request, 1024)) as Response).status).toBe(400);
    expect(body.cancelled()).toBe(true);
  }
});

function streamedBody(signal?: AbortSignal) {
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const { promise: buffered, resolve } = Promise.withResolvers<void>();
  let cancelled = false;
  const request = new Request("https://paws.example", {
    method: "POST",
    signal,
    body: new ReadableStream<Uint8Array>(
      {
        start(controller) {
          stream = controller;
          stream.enqueue(Buffer.from("abc"));
        },
        pull() {
          resolve();
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    ),
  });
  return { request, stream, buffered, cancelled: () => cancelled };
}

test("the byte budget counts concurrent reads and releases bytes when they end", async () => {
  const read = createBodyReader({ slots: 2, maxBufferedBytes: 6 });
  const first = streamedBody();
  const second = streamedBody();
  const pending = read(first.request, 10);
  try {
    await first.buffered;
    const overflow = read(second.request, 10);
    await second.buffered;
    second.stream.enqueue(Buffer.from("d"));
    const response = (await overflow) as Response;
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).toBe("Webhook intake is busy. Retry shortly.");
    expect(second.cancelled()).toBe(true);
    expect(await read(new Request(first.request.url, { method: "POST", body: "abc" }), 10)).toEqual(
      Buffer.from("abc"),
    );
  } finally {
    first.stream.close();
    await pending;
  }
  expect(
    await read(new Request(first.request.url, { method: "POST", body: "abcdef" }), 10),
  ).toEqual(Buffer.from("abcdef"));
});

test.each(["deadline", "abort", "size", "read error"] as const)(
  "the body reader releases its slot and bytes after %s",
  async (exit) => {
    const read = createBodyReader({ slots: 1, maxBufferedBytes: 6 });
    const caller = new AbortController();
    const body = streamedBody(caller.signal);
    const result = read(body.request, 6, exit === "deadline" ? 10 : undefined);
    await body.buffered;
    if (exit === "abort") caller.abort();
    if (exit === "size") body.stream.enqueue(Buffer.from("defg"));
    if (exit === "read error") body.stream.error(new Error("read failed"));
    const response = (await result) as Response;
    expect(response.status).toBe({ deadline: 408, abort: 408, size: 413, "read error": 400 }[exit]);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(
      await read(new Request(body.request.url, { method: "POST", body: "abcdef" }), 6),
    ).toEqual(Buffer.from("abcdef"));
  },
);
