import type { InferenceCatalogue, Q } from "../src/db";

const AGENTS: Readonly<Record<string, ReturnType<InferenceCatalogue["agent"]>>> = {
  claude: {
    ownProvider: "anthropic",
    protocols: ["anthropic-messages"],
    modelNote: (model) => (model.includes("claude-") ? null : "Not a Claude model."),
  },
  codex: { ownProvider: "openai", protocols: ["openai-responses"] },
  opencode: { protocols: ["anthropic-messages", "openai-responses", "openai-chat"] },
};

/* Why: The two made-up providers prove that nothing depends on a provider's name. */
export const TEST_INFERENCE: InferenceCatalogue = {
  agent: (id) => AGENTS[id],
  providers: [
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
      label: "North",
      endpoints: {
        "anthropic-messages": "https://north.example/api",
        "openai-responses": "https://north.example/api/v1",
        "openai-chat": "https://north.example/api/v1",
      },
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
  agent: () => ({ ownProvider: "key", protocols: ["openai-chat"] }),
  providers: [
    { name: "key", label: "Sample", endpoints: { "openai-chat": "https://sample.example" } },
  ],
};

type Model = {
  model: string;
  tools?: boolean;
  listed?: boolean;
  protocols?: ("anthropic-messages" | "openai-responses" | "openai-chat")[];
};

export const inferenceModels =
  (provider: string, ...models: Model[]) =>
  (q: Q) =>
    q.orm.insert(q.t.inferenceModel).values(
      models.map(({ model, tools = true, listed = true, protocols }) => ({
        provider,
        model,
        label: model,
        tools,
        listed,
        protocols: protocols ?? ["anthropic-messages", "openai-responses", "openai-chat"],
        fetchedAt: 0,
      })),
    );
