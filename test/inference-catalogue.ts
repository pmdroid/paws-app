import type { InferenceCatalogue, Q } from "../src/db";
import type { InferenceProvider } from "../src/plugins";
import { fakeInferenceProvider } from "../src/plugins/fake-inference-provider";

const AGENTS: Readonly<Record<string, ReturnType<InferenceCatalogue["agent"]>>> = {
  claude: {
    usualProvider: "anthropic",
    ownProvider: "anthropic",
    protocols: ["anthropic-messages"],
    modelNote: (model) => (model.includes("claude-") ? null : "Not a Claude model."),
  },
  codex: { usualProvider: "openai", ownProvider: "openai", protocols: ["openai-responses"] },
  opencode: {
    usualProvider: "opencode-console",
    protocols: ["anthropic-messages", "openai-responses", "openai-chat"],
  },
};

/* Why: The two made-up providers prove that nothing depends on a provider's name. */
export const TEST_INFERENCE: InferenceCatalogue = {
  agent: (id) => AGENTS[id],
  providers: [
    { name: "opencode-console", label: "OpenCode account", endpoints: {} },
    {
      name: "anthropic",
      label: "Anthropic",
      endpoints: { "anthropic-messages": "https://anthropic.example" },
    },
    {
      name: "openai",
      label: "OpenAI",
      endpoints: { "openai-responses": "https://openai.example/v1" },
    },
    {
      name: "north",
      helpers: {
        text: [
          {
            format: "openai-chat",
            path: "/chat/completions",
            generate: async () => ({ reason: "unavailable" }),
          },
        ],
      },
      label: "North",
      endpoints: {
        "anthropic-messages": "https://north.example/api",
        "openai-responses": "https://north.example/api/v1",
        "openai-chat": "https://north.example/api/v1",
      },
    },
    {
      name: "east",
      helpers: {
        text: [
          {
            ...{ format: "openai-chat", path: "/chat/completions" },
            generate: async () => ({ reason: "unavailable" }),
          },
        ],
      },
      label: "East",
      endpoints: { "openai-chat": "https://east.example/v1" },
    },
    {
      name: "south",
      label: "South",
      endpoints: { "openai-responses": "https://south.example/v1" },
    },
  ],
};

/* Why: A made-up agent whose maker takes the key its test account holds. */
export const OWN_KEY_INFERENCE: InferenceCatalogue = {
  agent: () => ({ usualProvider: "key", ownProvider: "key", protocols: ["openai-chat"] }),
  providers: [
    { name: "key", label: "Sample", endpoints: { "openai-chat": "https://sample.example" } },
  ],
};

/* Security: Offline. A check that fails repeats the key, as a careless plugin would. */
export function testInferenceProviders(accepted: Iterable<string>, catalogue = TEST_INFERENCE) {
  const keys = new Set(accepted);
  const checks: { provider: string; key: string }[] = [];
  let offline = false;
  const base = fakeInferenceProvider();
  const withKey = catalogue.providers.filter(({ endpoints }) => Object.keys(endpoints).length > 0);
  const providers = withKey.map(({ name, label, endpoints }): InferenceProvider => ({
    ...base,
    definition: { ...base.definition, name },
    label,
    endpoints: endpoints as InferenceProvider["endpoints"],
    async checkKey(key) {
      checks.push({ provider: name, key });
      if (offline) throw new Error(`fetch failed for ${key}`);
      return keys.has(key);
    },
  }));
  return { providers, checks, setOffline: (value: boolean) => (offline = value) };
}

type Model = {
  model: string;
  tools?: boolean;
  listed?: boolean;
  protocols?: ("anthropic-messages" | "openai-responses" | "openai-chat")[];
  price?: number;
};

export const inferenceModels =
  (provider: string, ...models: Model[]) =>
  (q: Q) =>
    q.orm.insert(q.t.inferenceModel).values(
      models.map(({ model, tools = true, listed = true, protocols, price }) => ({
        provider,
        model,
        label: model,
        tools,
        listed,
        protocols: protocols ?? ["anthropic-messages", "openai-responses", "openai-chat"],
        ...(price === undefined ? {} : { inputMicros: price, outputMicros: price }),
        fetchedAt: 0,
      })),
    );
