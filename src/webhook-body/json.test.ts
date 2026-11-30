import { expect, test } from "bun:test";
import { JsonBodyError, jsonResponse, readBoundedJson } from ".";

function jsonRequest(
  body: string | ReadableStream<Uint8Array> | null,
  headers: Record<string, string> = {},
  signal?: AbortSignal,
) {
  return new Request("https://paws.example/v1/heartbeat", {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
    ...(signal ? { signal } : {}),
    ...(body === null ? {} : { body }),
  });
}

function pendingStream() {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, cancelled: () => cancelled };
}

async function refusal(read: Promise<unknown>) {
  const error = await read.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(JsonBodyError);
  return (error as JsonBodyError).reason;
}

test("reads a JSON body up to the limit, inclusive", async () => {
  const body = JSON.stringify({ name: "京都" });
  expect(await readBoundedJson(jsonRequest(body), Buffer.byteLength(body))).toEqual({
    name: "京都",
  });
});

test("refuses a wrong content type, a missing body and a malformed or oversized length", async () => {
  expect(
    await refusal(readBoundedJson(jsonRequest("{}", { "content-type": "text/plain" }), 64)),
  ).toBe("type");
  expect(await refusal(readBoundedJson(jsonRequest(null), 64))).toBe("missing");
  for (const length of ["-1", "1.5", "2x"]) {
    const body = pendingStream();
    expect(
      await refusal(readBoundedJson(jsonRequest(body.stream, { "content-length": length }), 64)),
    ).toBe("length");
    expect(body.cancelled()).toBe(true);
  }
  const declared = pendingStream();
  expect(
    await refusal(readBoundedJson(jsonRequest(declared.stream, { "content-length": "65" }), 64)),
  ).toBe("size");
  expect(declared.cancelled()).toBe(true);
  expect(
    await refusal(readBoundedJson(jsonRequest(JSON.stringify({ pad: "x".repeat(64) })), 64)),
  ).toBe("size");
});

test("invalid JSON throws SyntaxError", async () => {
  await expect(readBoundedJson(jsonRequest("{"), 64)).rejects.toBeInstanceOf(SyntaxError);
});

test("a stalled body times out and a disconnected caller aborts, each cancelling the stream", async () => {
  const stalled = pendingStream();
  const timedOut = await readBoundedJson(jsonRequest(stalled.stream), 64, 10).catch(
    (error: unknown) => error,
  );
  expect((timedOut as Error).name).toBe("TimeoutError");
  expect(stalled.cancelled()).toBe(true);

  const controller = new AbortController();
  const pending = pendingStream();
  const read = readBoundedJson(jsonRequest(pending.stream, {}, controller.signal), 64).catch(
    (error: unknown) => error,
  );
  controller.abort();
  expect(((await read) as Error).name).toBe("AbortError");
  expect(pending.cancelled()).toBe(true);
});

test("jsonResponse answers JSON that is never cached", async () => {
  const response = jsonResponse({ ok: true }, 202);
  expect(response.status).toBe(202);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("content-type")).toContain("application/json");
  expect(await response.json()).toEqual({ ok: true });
  expect(jsonResponse(null).status).toBe(200);
});
