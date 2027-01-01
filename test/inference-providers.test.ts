import { createModelsDev } from "../packages/plugin-models-dev/src";
import { createSharedCatalog } from "../src/model-prices";
import { afterEach, describe, expect, test } from "bun:test";
import { createProvider as anthropic } from "../packages/plugin-anthropic/src/plugin";
import { createProvider as openai } from "../packages/plugin-openai/src/plugin";
import { createProvider as openrouter } from "../packages/plugin-openrouter/src/plugin";
import { createProvider as opencodeConsole } from "../packages/plugin-opencode-console/src/plugin";
import {
  createFakeAgentProvider,
  fakeInferenceProvider,
  inferenceProviderProblem,
  runnerAgents,
  withSignIns,
  type InferenceProvider,
  type KeyProvider,
  type ProviderSignIn,
} from "../src/plugins";
import { createOpencodeProvider, ownAgents } from "./plugin-sources";

const openrouterKey = (...args: Parameters<typeof openrouter>) =>
  openrouter(...args) as KeyProvider;
const KEY = "sk-private-marker";
const signal = () => AbortSignal.timeout(5_000);
const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

/* Why: A local server answers in the service's place, so redirects and aborts are the real ones. */
function service(answer: (request: Request) => Response | Promise<Response>) {
  const asked: { url: string; headers: Headers }[] = [];
  const server = Bun.serve({ port: 0, fetch: (request) => answer(request) });
  closers.push(() => server.stop(true));
  const request = (url: string, init?: RequestInit) => {
    asked.push({ url, headers: new Headers(init?.headers) });
    return fetch(new URL(new URL(url).pathname, server.url), init);
  };
  return { asked, request };
}
const answering = (body: unknown) => service(() => Response.json(body)).request;

const modelsDev = {
  anthropic: {
    models: {
      "claude-sonnet-9": {
        id: "claude-sonnet-9",
        name: "Claude Sonnet 9",
        tool_call: true,
        limit: { context: 1_000_000, output: 64_000 },
        cost: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
      },
      "claude-old": { id: "claude-old", status: "deprecated", cost: { input: 1, output: 2 } },
      changed: { id: 7 },
    },
  },
  openai: {
    models: {
      "gpt-9": { id: "gpt-9", tool_call: true, cost: { input: 1.25, output: 10 } },
      "gpt-free": { id: "gpt-free", name: "Free", cost: { input: 0, output: 0 } },
      "gpt-unpriced": { id: "gpt-unpriced", limit: { context: 0 } },
    },
  },
};

for (const [name, create, url, header, value] of [
  ["Anthropic", anthropic, "https://api.anthropic.com/v1/models", "x-api-key", KEY],
  ["OpenAI", openai, "https://api.openai.com/v1/models", "authorization", `Bearer ${KEY}`],
  [
    "OpenRouter",
    openrouterKey,
    "https://openrouter.ai/api/v1/key",
    "authorization",
    `Bearer ${KEY}`,
  ],
] as const)
  describe(name, () => {
    test("its addresses are ones Paws accepts", () => {
      const provider = create();
      expect(provider.label).toBe(name);
      expect(inferenceProviderProblem(provider)).toBeNull();
    });

    test("a good key passes, a refused one doesn't, and its replacement does", async () => {
      let status = 200;
      const { asked, request } = service(() => Response.json({}, { status }));
      const provider = create(request);
      expect(await provider.checkKey(KEY, signal())).toBe(true);
      expect(asked[0]!.url).toBe(url);
      expect(asked[0]!.headers.get(header)).toBe(value);
      for (status of [401, 403]) expect(await provider.checkKey(KEY, signal())).toBe(false);
      status = 200;
      expect(await provider.checkKey(`${KEY}-new`, signal())).toBe(true);
      expect(asked.at(-1)!.url).toBe(url);
      expect(asked.at(-1)!.headers.get(header)).toBe(`${value}-new`);
    });

    test("any other answer throws without the key", async () => {
      const late = Promise.withResolvers<Response>();
      closers.push(() => late.resolve(new Response()));
      const cases = [
        [() => new Response(KEY, { status: 500 }), signal()],
        [() => new Response(null, { status: 302, headers: { location: "/other" } }), signal()],
        [() => late.promise, AbortSignal.timeout(50)],
      ] as const;
      for (const [answer, limit] of cases) {
        const { asked, request } = service(answer);
        const error = await create(request)
          .checkKey(KEY, limit)
          .then(
            () => null,
            (failure: unknown) => failure,
          );
        expect(error).toBeInstanceOf(Error);
        expect(Bun.inspect(error)).not.toContain(KEY);
        expect(asked).toHaveLength(1);
      }
    });

    test("a list that fails throws", async () => {
      const failing = service(() => new Response(null, { status: 500 })).request;
      if (create(failing).catalogProvider) {
        await expect(createModelsDev(failing).read(signal())).rejects.toThrow(
          "failed with status 500",
        );
        await expect(create(failing).models(signal())).rejects.toThrow("catalog");
      } else
        await expect(create(failing).models(signal())).rejects.toThrow("failed with status 500");
      for (const data of ["changed", [], [{ id: 7 }]])
        await expect(create(answering({ data })).models(signal())).rejects.toThrow();
    });
  });

test("Anthropic's and OpenAI's models and prices come from models.dev", async () => {
  const { asked, request } = service(() => Response.json(modelsDev));
  const source = createModelsDev(request);
  const read = createSharedCatalog(() => source);
  const list = async (provider: KeyProvider) =>
    provider.models(signal(), [...(await read()).get(provider.catalogProvider!)!.values()]);
  expect(await list(anthropic(request))).toEqual([
    {
      id: "claude-sonnet-9",
      label: "Claude Sonnet 9",
      contextTokens: 1_000_000,
      tools: true,
      protocols: ["anthropic-messages"],
      price: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    },
  ]);
  expect(await list(openai(request))).toEqual([
    {
      id: "gpt-9",
      label: "gpt-9",
      contextTokens: null,
      tools: true,
      protocols: ["openai-responses"],
      price: { input: 1.25, output: 10 },
    },
    {
      id: "gpt-free",
      label: "Free",
      contextTokens: null,
      tools: false,
      protocols: ["openai-responses"],
      price: { input: 0, output: 0 },
    },
    {
      id: "gpt-unpriced",
      label: "gpt-unpriced",
      contextTokens: null,
      tools: false,
      protocols: ["openai-responses"],
      price: null,
    },
  ]);
  expect(asked.map(({ url }) => url)).toEqual(["https://models.dev/api.json"]);
  await expect(openai(request).models(signal(), [])).rejects.toThrow("catalog doesn't list openai");
});

test("OpenRouter's prices are per million tokens, and entries that pick a model per request are left out", async () => {
  const tools = ["tools", "max_tokens"];
  const models = await openrouterKey(
    answering({
      data: [
        {
          id: "z-ai/glm-9",
          name: "Z.AI: GLM 9",
          context_length: 200_000,
          supported_parameters: tools,
          pricing: {
            prompt: "0.0000006",
            completion: "0.0000022",
            input_cache_read: "0.00000011",
            input_cache_write: "0",
          },
        },
        {
          id: "z-ai/glm-9:free",
          supported_parameters: ["max_tokens"],
          pricing: { prompt: "0", completion: "0" },
        },
        { id: "acme/unpriced", pricing: { prompt: "", completion: "soon" } },
        { id: "openrouter/auto", pricing: { prompt: "-1", completion: "-1" } },
        { id: "openrouter/free", pricing: { prompt: "0", completion: "0" } },
        { id: "acme/router", pricing: { prompt: "-1", completion: "-1" } },
        { id: "acme/changed", pricing: { prompt: 3 } },
      ],
    }),
  ).models(signal());
  const protocols = ["openai-chat", "openai-responses", "anthropic-messages"] as const;
  expect(models).toEqual([
    {
      id: "z-ai/glm-9",
      label: "Z.AI: GLM 9",
      contextTokens: 200_000,
      tools: true,
      protocols,
      price: { input: 0.6, output: 2.2, cacheRead: 0.11, cacheWrite: 0 },
    },
    {
      id: "z-ai/glm-9:free",
      label: "z-ai/glm-9:free",
      contextTokens: null,
      tools: false,
      protocols,
      price: { input: 0, output: 0 },
    },
    {
      id: "acme/unpriced",
      label: "acme/unpriced",
      contextTokens: null,
      tools: false,
      protocols,
      price: null,
    },
  ]);
});

test("each coding agent names its formats and its own maker", () => {
  const agents = ownAgents();
  expect(agents.map(({ definition }) => definition.name)).toEqual(runnerAgents);
  expect(agents.map(({ inference }) => [inference?.ownProvider, inference?.protocols])).toEqual([
    ["anthropic", ["anthropic-messages"]],
    ["openai", ["openai-responses"]],
    [undefined, ["openai-chat", "openai-responses", "anthropic-messages"]],
  ]);
  const note = agents[0]!.inference!.modelNote!;
  expect(note("claude-sonnet-9")).toBeNull();
  expect(note("anthropic/claude-sonnet-9")).toBeNull();
  expect(note("z-ai/glm-9")).toContain("only with Claude models");
});

test("a provider offers a plan login, an API key or both, and each login is complete", () => {
  const { definition, label: _label, signIns, ...key } = fakeInferenceProvider("sample-agent");
  const [plan] = signIns!;
  const problem = (change: Partial<InferenceProvider>) =>
    inferenceProviderProblem({ definition, ...change });
  expect(problem({ ...key, signIns })).toBeNull();
  expect(problem(key)).toBeNull();
  expect(problem({ signIns })).toBeNull();
  expect(problem({})).toContain("no plan login and takes no API key");
  expect(problem({ signIns, key: key.key })).toContain("only some of the parts");
  expect(problem({ signIns: [plan!, plan!] })).toContain("there twice");
  expect(problem({ signIns: [plan!, { ...plan!, agent: "other-agent" }] })).toBeNull();
  expect(problem({ signIns: [{ ...plan!, agent: "" }] })).toContain("names no agent");
  const browser: ProviderSignIn = {
    ...createOpencodeProvider().signIns[1],
    neededSetting: undefined,
    agent: "sample-agent",
  };
  expect(browser).toMatchObject({ kind: "browser", quotaRecheckMs: 86_400_000 });
  expect(problem({ signIns: [browser] })).toBeNull();
  for (const quotaRecheckMs of [59_999, 60_000.1, 86_400_001])
    expect(problem({ signIns: [{ ...browser, quotaRecheckMs }] })).toContain(
      "quota recheck interval",
    );
  expect(problem({ signIns: [{ ...browser, neededSetting: "missing" }] })).toContain(
    "needs a boolean setting",
  );
});

test("an agent gets the logins of the providers that run, and Paws' own agents only those of Paws' own providers", () => {
  const ids = (agent: string, ...providers: InferenceProvider[]) =>
    withSignIns(createFakeAgentProvider(agent), providers).signIns.map(
      ({ provider, id }) => `${provider}:${id}`,
    );
  const example = fakeInferenceProvider("sample-agent", "claude");
  expect(ids("sample-agent", example)).toEqual(["example-inference:plan"]);
  expect(ids("sample-agent")).toEqual([]);
  const other = { ...example, definition: { ...example.definition, name: "other-inference" } };
  expect(ids("sample-agent", example, other)).toEqual([]);
  expect(ids("claude", example, anthropic(), openai())).toEqual(["anthropic:setup-token"]);
  expect(ids("codex", anthropic(), openai())).toEqual(["openai:device"]);
  expect(ids("opencode", anthropic(), openai(), opencodeConsole())).toEqual([
    "opencode-console:device",
  ]);
});

test("helper declarations require a workspace-key provider and matching, bounded routes", () => {
  const previous = fakeInferenceProvider("sample-agent");
  const { definition, signIns } = previous;
  const standard = openai().helpers!;
  const route = standard.text[0]!;
  const embedding = standard.embeddings!;
  const model = { id: "example-vector-2", dimensions: 1536 };
  expect(inferenceProviderProblem(previous)).toBeNull();
  expect(inferenceProviderProblem({ definition, signIns, helpers: standard })).toContain("helper");
  expect(inferenceProviderProblem({ ...previous, helpers: { text: [route] } })).toBeNull();
  expect(
    inferenceProviderProblem({
      ...previous,
      helpers: { ...standard, embeddings: { ...embedding, models: [model] } },
    }),
  ).toBeNull();
  for (const path of [
    "https://elsewhere.example",
    "//elsewhere.example",
    "/../other",
    "/v1?token",
    "/v1#other",
  ])
    expect(
      inferenceProviderProblem({ ...previous, helpers: { text: [{ ...route, path }] } }),
    ).toContain("helper");
  for (const text of [[], [route, route], [{ ...route, format: "openai-chat" as const }]])
    expect(inferenceProviderProblem({ ...previous, helpers: { text } })).toContain("helper");
  for (const models of [[], [model, model], [{ ...model, dimensions: 0 }], [{ ...model, id: "" }]])
    expect(
      inferenceProviderProblem({
        ...previous,
        helpers: { ...standard, embeddings: { ...embedding, models } },
      }),
    ).toContain("helper");
});

test("each provider signs a request with its own header, and OpenRouter keeps to the chosen model", () => {
  const passing = (provider: KeyProvider) => provider as Required<KeyProvider>;
  const bearer = { authorization: `Bearer ${KEY}` };
  const router = passing(openrouterKey());
  expect(passing(anthropic()).keyHeaders("anthropic-messages", KEY)).toEqual({ "x-api-key": KEY });
  expect(passing(openai()).keyHeaders("openai-responses", KEY)).toEqual(bearer);
  for (const protocol of ["openai-chat", "openai-responses", "anthropic-messages"] as const)
    expect(router.keyHeaders(protocol, KEY)).toEqual(bearer);

  const body = { model: "acme/large", tools: [{ type: "function" }] };
  for (const field of ["models", "fallbacks", "route", "preset", "plugins", "provider"]) {
    expect(router.refused("openai-chat", { ...body, [field]: [] })).toBe(field);
    expect(passing(anthropic()).refused("anthropic-messages", { ...body, [field]: [] })).toBeNull();
  }
  const search = { type: "openrouter:web_search" };
  expect(router.refused("openai-chat", { ...body, tools: [search] })).toBe("tools");
  expect(router.refused("openai-responses", { tools: [{ type: "x", tools: [search] }] })).toBe(
    "tools",
  );
  expect(router.refused("openai-chat", body)).toBeNull();
  expect(passing(openai()).refused("openai-responses", body)).toBeNull();
});
