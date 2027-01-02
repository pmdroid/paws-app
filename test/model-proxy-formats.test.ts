import { expect, test } from "bun:test";
import type { InferenceProtocol } from "../src/core";
import {
  answerHeaders,
  isCompressed,
  isRemovable,
  keyRemover,
  KEY_REMOVED,
  providerHeaders,
} from "../src/model-proxy/answer";
import { createRequestMemory } from "../src/model-proxy/memory";
import { modelPath, ModelRequestRefused, readModelRequest } from "../src/model-proxy/formats";

const read = (protocol: InferenceProtocol, body: unknown, only: string | null = null) => {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return readModelRequest(protocol, new TextEncoder().encode(text), only).body;
};
const model = "m";
const kept = { model, store: false };

test("only the four addresses pass, and only Anthropic's format takes a query", () => {
  for (const path of ["v1/messages", "v1/messages/count_tokens", "responses", "chat/completions"])
    expect(modelPath(path, "")?.path).toBe(path);
  expect(modelPath("v1/messages", "?beta=true")?.query).toBe("?beta=true");
  for (const [path, query] of [
    ["v1/messages", "?beta=true&x=1"],
    ["v1/messages", "?key=1"],
    ["responses", "?beta=true"],
    ["v1/models", ""],
    ["v1/messages/", ""],
    ["constructor", ""],
  ] as const)
    expect([path, query, modelPath(path, query)]).toEqual([path, query, null]);
});

test.each<[InferenceProtocol, unknown]>([
  ["anthropic-messages", { model, mcp_servers: [] }],
  ["anthropic-messages", { model, container: "c" }],
  ["anthropic-messages", { model, fallbacks: ["other"] }],
  ["anthropic-messages", { model, fallbacks: [{ model: "other" }] }],
  ["anthropic-messages", { model, fallbacks: "other" }],
  ["anthropic-messages", { model, tools: { type: "mcp" } }],
  ["openai-responses", { model }],
  ["openai-responses", { model, store: true }],
  ["openai-responses", { model, store: null }],
  ["openai-responses", { ...kept, background: true }],
  ["openai-responses", { ...kept, previous_response_id: "r" }],
  ["openai-responses", { ...kept, conversation: "c" }],
  ["openai-responses", { ...kept, prompt: { id: "p" } }],
  ["openai-responses", { ...kept, tools: [{ type: "mcp" }] }],
  ["openai-responses", { ...kept, tools: [{ type: "file_search" }] }],
  ["openai-responses", { ...kept, tools: [{ type: "namespace", tools: [{ type: "mcp" }] }] }],
  ["openai-responses", { ...kept, input: [{ tools: [{ type: "code_interpreter" }] }] }],
  ["openai-chat", { model, store: true }],
  ["openai-chat", { model, store: "yes" }],
  ["openai-chat", {}],
  ["openai-chat", { model: 1 }],
  ["openai-chat", []],
  ["openai-chat", "null"],
  ["openai-chat", '"text"'],
  ["openai-chat", "{"],
  ["openai-chat", '\uFEFF{"model":"m"}'],
  ["openai-chat", '{"model":"m","model":"m"}'],
  ["openai-chat", String.raw`{"model":"m","\u006dodel":"other"}`],
  ["openai-chat", '{"model":"m","a":[{"b":{"c":1,"d":[],"c":2}}]}'],
  ["openai-chat", String.raw`{"model":"m","a":"\\","b":1,"a":2}`],
])("%s refuses %j", (protocol, body) => {
  expect(() => read(protocol, body)).toThrow(ModelRequestRefused);
});

test.each<[InferenceProtocol, unknown]>([
  ["anthropic-messages", { model, fallbacks: [model, { model }], new_field: { any: 1 } }],
  ["anthropic-messages", { model, tools: [{ type: "web_search_20250305", name: "web_search" }] }],
  ["openai-responses", { ...kept, tools: [{ type: "function" }], input: "text", new_field: 1 }],
  ["openai-chat", { model, store: false }],
  [
    "openai-chat",
    String.raw`{"model":"m","a":{"x":"{\"x\":1,\"x\":2}"},"b":{"x":[{"x":1},{"x":1}]}}`,
  ],
])("%s passes %j", (protocol, body) => {
  expect(read(protocol, body).model).toBe(model);
});

test("a fixed model is the only one that passes", () => {
  expect(read("openai-chat", { model }, model).model).toBe(model);
  expect(() => read("openai-chat", { model: "m:online" }, model)).toThrow(/only the model/);
});

test("bytes that are not UTF-8 are refused, and a refusal repeats nothing of the request", () => {
  const bytes = new Uint8Array([
    ...new TextEncoder().encode('{"model":"m","a":"'),
    0xff,
    0x22,
    0x7d,
  ]);
  expect(() => readModelRequest("openai-chat", bytes, null)).toThrow("not valid JSON");
  for (const body of ['{"private words', { model, store: "private words" }])
    expect(() => read("openai-chat", body)).toThrow(/^(?!.*private).*$/);
});

test("a big request with many nested parts is read without a stack overflow", () => {
  const nested = `{"model":"m","a":${"[".repeat(5_000)}${"]".repeat(5_000)},"b":"${"x".repeat(5_000_000)}"}`;
  expect(read("openai-chat", nested).model).toBe("m");
});

test("a request with too many parts is refused before it is parsed", () => {
  const nested = `${'{"a":'.repeat(200_000)}1${"}".repeat(200_000)}`;
  for (const a of [nested, `[${"{},".repeat(200_000)}{}]`])
    expect(() => read("openai-chat", `{"model":"m","a":${a}}`)).toThrow("too many parts");
});

test("many long names are refused like many parts", () => {
  expect(() => read("openai-chat", { model, ["n".repeat(7_000_000)]: 1 })).toThrow(
    "too many parts",
  );
});

test("a server takes one request of the full size, and what it takes counts until it is gone", () => {
  const MB = 1024 * 1024;
  const memory = createRequestMemory(256 * MB);
  const big = memory.take(32 * MB)!;
  expect(memory.take(32 * MB)).toBeNull();
  const small = memory.take(MB)!;
  big.check(() => 10);
  expect(memory.take(32 * MB)).toBeNull();
  small.check(() => 10);
  big.release();
  small.release();
  expect(memory.take(32 * MB)).not.toBeNull();
});

const KEY = "sk-abcabcabd";
const pieces = (parts: string[], key = KEY) => {
  const remover = keyRemover(key);
  const out = parts.map((part) => Buffer.from(remover.push(Buffer.from(part))).toString());
  return { out, all: out.join("") + Buffer.from(remover.rest()).toString() };
};

test("the key never comes back, wherever an answer is split", () => {
  const text = `a ${KEY} b ${KEY}${KEY} sk-abcabc`;
  const clean = text.replaceAll(KEY, KEY_REMOVED);
  for (let first = 0; first <= text.length; first++)
    for (let second = first; second <= text.length; second += 3)
      expect(
        pieces([text.slice(0, first), text.slice(first, second), text.slice(second)]).all,
      ).toBe(clean);
  expect(pieces([...text]).all).toBe(clean);
});

test("a key that JSON escapes is replaced too, wherever it is split", () => {
  const hex = (char: string) => char.charCodeAt(0).toString(16).padStart(4, "0");
  const all = [...KEY].map((char) => `\\u${hex(char)}`).join("");
  const some = KEY.replace("-", "\\u002D").replace("s", "\\u0073");
  const text = `{"a":"${all}","b":"${some}","c":"\\u0073k-\\n"}`;
  expect(JSON.parse(text)).toMatchObject({ a: KEY, b: KEY });
  const clean = `{"a":"${KEY_REMOVED}","b":"${KEY_REMOVED}","c":"\\u0073k-\\n"}`;
  for (let at = 0; at <= text.length; at++)
    expect(pieces([text.slice(0, at), text.slice(at)]).all).toBe(clean);
  expect(pieces([...text]).all).toBe(clean);
});

test.each([KEY, String.raw`\a"b/c\\d\\\"u005ce`, 'uu"n', "nbu0", "/u0075"])(
  "the key %s is found in any JSON, and the JSON stays valid",
  (key) => {
    const all = [...key].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
    const once = JSON.stringify(key);
    const inner = [once, `"${all}"`, once.replaceAll("/", "\\/")];
    for (const text of [...inner, ...inner.map((json) => JSON.stringify({ json }))]) {
      const answer = `{"before":"\\\\","a":${text},"after":"\\n"}`;
      const { all: whole } = pieces([answer], key);
      expect(JSON.parse(whole)).toMatchObject({ before: "\\", after: "\n" });
      expect(whole).toContain(KEY_REMOVED);
      expect(whole.split(KEY_REMOVED)[1]).toMatch(/^[\\"}]+,"after/);
      expect(pieces([...answer], key).all).toBe(whole);
    }
    expect(pieces([`plain ${key} text`], key).all).toBe(`plain ${KEY_REMOVED} text`);
  },
);

test("a key that can't be found in an answer is not used", () => {
  expect([KEY, "a\\b", "", "\\", "kéy", "a b"].map(isRemovable)).toEqual([
    ...[true, true, false, false, false, false],
  ]);
});

test("text with many backslashes stays as it is and is passed on at once", () => {
  const text = "\\".repeat(1_000_001);
  const { out, all } = pieces([text, "x"]);
  expect(all).toBe(`${text}x`);
  expect(out[0]!.length).toBeGreaterThan(text.length - 70);
});

test("a piece that can't start the key goes on at once", () => {
  expect(pieces(["data: 1\n\n", "data: s"]).out).toEqual(["data: 1\n\n", "data: "]);
});

const sent = new Headers({
  ...{ authorization: "Bearer grant", "x-api-key": "other", cookie: "c", host: "paws" },
  ...{ "openai-organization": "o", "openai-project": "p", "x-paws-runner": "r" },
  ...{ "x-forwarded-for": "1.2.3.4", via: "proxy", connection: "x-hop", "x-hop": "1" },
  ...{ "proxy-authorization": "p", "accept-encoding": "gzip", "content-length": "3" },
  ...{ "content-type": "application/json", accept: "text/event-stream", "user-agent": "agent" },
  ...{ "anthropic-version": "2023-06-01", "anthropic-beta": "b", "x-stainless-lang": "js" },
});
const five = {
  ...{ "content-type": "application/json", accept: "text/event-stream", "user-agent": "agent" },
  ...{ "anthropic-version": "2023-06-01", "anthropic-beta": "b" },
};

test("a maker gets the agent's headers without sign-ins, and another provider only five", () => {
  const added = { "x-api-key": KEY, "accept-encoding": "identity" };
  const headers = (maker: boolean) =>
    Object.fromEntries(providerHeaders(sent, maker, { "x-api-key": KEY }));
  expect(headers(true)).toEqual({ ...five, ...added, "x-stainless-lang": "js" });
  expect(headers(false)).toEqual({ ...five, ...added });
  expect(() => providerHeaders(sent, true, { "x-api-key": 1 })).toThrow();
});

test("an answer keeps its type, retry times, request ID and rate limits, without the key", () => {
  const back = answerHeaders(
    new Headers({
      ...{ "content-type": "text/event-stream", "retry-after": "3", "request-id": `r-${KEY}` },
      ...{ "anthropic-ratelimit-tokens-limit": "5", "x-ratelimit-reset": "9" },
      ...{ [`x-ratelimit-${KEY}`]: "1", [`x-ratelimit-limit-${KEY}`]: "1" },
      ...{ "set-cookie": "a=b", server: "s", location: "https://x", "openai-organization": "o" },
    }),
    KEY,
  );
  expect(Object.fromEntries(back)).toEqual({
    ...{ "content-type": "text/event-stream", "retry-after": "3" },
    ...{ "request-id": `r-${KEY_REMOVED}`, "cache-control": "no-store" },
    ...{ "anthropic-ratelimit-tokens-limit": "5", "x-ratelimit-reset": "9" },
  });
  expect(isCompressed(new Headers({ "content-encoding": "gzip" }))).toBe(true);
  expect(isCompressed(new Headers({ "content-encoding": "identity" }))).toBe(false);
});
