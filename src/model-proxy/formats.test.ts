import { expect, test } from "bun:test";
import { INFERENCE_PROTOCOLS, type InferenceProtocol } from "../core";
import { fakeInferenceProvider } from "../plugins";
import { createRequestMemory, protocolOfCall, requestProblem, type RequestHold } from ".";

const MARK = "private-value";
function check(protocol: InferenceProtocol, value: unknown, model?: string, limit?: number) {
  const raw = typeof value === "string" || Buffer.isBuffer(value) ? value : JSON.stringify(value);
  const body = new Uint8Array(Buffer.from(raw));
  const hold = createRequestMemory({ limit }).hold(body.length) as RequestHold;
  return requestProblem({ protocol, body, hold, model, provider: fakeInferenceProvider() });
}
const chat = (text: unknown) => check("openai-chat", text)?.text;

test("only the known paths pass, with the query beta only for Anthropic's format", () => {
  const ask = (path: string) =>
    protocolOfCall(path.split("?")[0]!, new URLSearchParams(path.split("?")[1]));
  const paths = "v1/messages?beta=true v1/messages/count_tokens responses chat/completions";
  const [anthropic, responses, chats] = INFERENCE_PROTOCOLS;
  expect(paths.split(" ").map(ask)).toEqual([anthropic, anthropic, responses, chats]);
  const others = ["", "/responses", "responses/", "v1/../responses", "v1/files"];
  for (const path of [...others, "responses?beta=true", "v1/messages?beta=true&key=1"])
    expect(ask(path)).toBeNull();
});

test("each field and tool on the list is refused without its value, and an unknown field passes", () => {
  const tools = ["mcp", "file_search", "code_interpreter"].flatMap((type) => {
    const own = { tools: [{ type, name: MARK }] };
    return [own, { tools: [{ type: "namespace", tools: [own] }] }, { input: [own] }];
  });
  const each = (names: string) => names.split(" ").map((name) => ({ [name]: [{ model: MARK }] }));
  const responses = [
    ...each("store background previous_response_id conversation prompt"),
    ...[{ store: true }, { store: undefined }, { prompt: null }, ...tools],
  ];
  const same = { fallbacks: [{ model: "m" }] };
  const cases: [InferenceProtocol, object, readonly object[]][] = [
    ["anthropic-messages", same, [...each("mcp_servers container fallbacks"), { container: null }]],
    ["openai-responses", { store: false }, responses],
    ["openai-chat", {}, [{ store: true }]],
  ];
  for (const [protocol, more, refusals] of cases) {
    const good = { model: "m", [MARK]: 1, tools: [{ type: "function" }], ...more };
    expect(check(protocol, good)).toBeNull();
    expect(check(protocol, good, "m")).toBeNull();
    expect(check(protocol, good, MARK)?.text).toBe("This key is for another model.");
    for (const bad of [...refusals, { model: undefined }, { example_account: MARK }]) {
      const problem = check(protocol, { ...good, ...bad });
      expect(problem?.kind).toBe("refused");
      expect(problem?.text).not.toContain(MARK);
    }
  }
});

test("a repeated field is found at any depth, also escaped", () => {
  for (const pair of ['"a":1,"a":2', '"a":1,"\\u0061":2', '"a/":{"b":[1]},"a\\/":2'])
    for (const wrap of [
      pair,
      `"x":[{"y":"\\\\\\""},{"z":{${pair}}}]`,
      `"x":${"[".repeat(50_000)}{${pair}}${"]".repeat(50_000)}`,
    ])
      expect(chat(`{"model":"m",${wrap}}`)).toContain("the same field twice");
  const once = '{"model":"m","a":{"a":"a"},"b":[{"a":1},{"a":1},"a","a"],"c":"\\",\\"a\\":1"}';
  expect(chat(once)).toBeUndefined();
});

test("a body that isn't a JSON object in UTF-8 is refused, and nesting overflows no stack", () => {
  const good = '{"model":"m"}';
  const broken = ["", "[]", "null", '"m"', '{"model":"m"', '{"m', '{"\\x":1}', `${good}}`];
  const encoded = [Buffer.from('{"a":"\xff"}', "latin1"), Buffer.from(good, "utf16le")];
  for (const body of [...broken, ...encoded, `\ufeff${good}`]) expect(chat(body)).toMatch(/UTF-8/);
  const deep = (open: string, close: string) => open.repeat(99_000) + 1 + close.repeat(99_000);
  for (const value of [deep("[", "]"), deep('{"a":', "}")])
    expect(chat(`{"model":"m","x":${value}}`)).toBeUndefined();
  const tools = `${'[{"tools":'.repeat(40_000)}[{"type":"mcp"}]${"}]".repeat(40_000)}`;
  const nested = check("openai-responses", `{"model":"m","store":false,"tools":${tools}}`);
  expect(nested?.text).toContain('"mcp"');
});

test("too many parts are refused, and a long name counts as several", () => {
  // Why: Two brackets and the two commas between the fields are parts too.
  const many = (ones: number, name: string) =>
    chat(`{"model":"m","x":[1${",1".repeat(ones)}],"${name}":1}`) ?? "passes";
  const long = ["n", "é", "\\u006e"].map((letter) => many(99_995, letter.repeat(63)));
  expect([many(99_996, "n"), ...long]).toEqual(Array(4).fill("passes"));
  for (const refused of [many(99_997, "n"), many(99_995, "n".repeat(64))])
    expect(refused).toContain("too many");
});

test("a check that needs more memory than there is says whether waiting helps", () => {
  const body = Buffer.from(`{"model":"m","x":[1${",1".repeat(99)}]}`);
  const own = 6 * body.length + 102 * 900;
  expect(check("openai-chat", body, undefined, own)).toBeNull();
  expect(check("openai-chat", body, undefined, own - 1)?.kind).toBe("too-large");
  const memory = createRequestMemory({ limit: own + 2_000 });
  const [hold] = [memory.hold(body.length), memory.hold(1_001)] as RequestHold[];
  const request = { protocol: "openai-chat", body, hold: hold!, provider: {} } as const;
  expect(requestProblem(request)?.kind).toBe("busy");
});
