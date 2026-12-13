export type ModelProvider = "anthropic" | "openai" | "openrouter";

export const MODEL_PROVIDERS: readonly ModelProvider[] = ["anthropic", "openai", "openrouter"];

export type ModelFetch = (url: string, init: RequestInit) => Promise<Response>;

export type CheckFailure =
  | "incomplete"
  | "missing_key"
  | "rejected_key"
  | "forbidden"
  | "unknown_model"
  | "tools_unsupported"
  | "no_tool_call"
  | "model_mismatch"
  | "rate_limited"
  | "billing"
  | "timeout"
  | "unreachable"
  | "provider_error"
  | "bad_response";

export const CHECK_FAILURES: Record<CheckFailure, string> = {
  incomplete: "Choose a provider and model, and confirm the privacy settings, before checking.",
  missing_key: "Save an API key for this provider before checking.",
  rejected_key: "The provider refused the key. It may be wrong, expired or revoked. Replace it.",
  forbidden: "The provider does not allow this key to use this model.",
  unknown_model: "The provider does not offer this model ID to this key.",
  tools_unsupported: "This model does not support tool calls. Choose a tool-capable model.",
  no_tool_call: "The model answered without calling the test tool. Choose a tool-capable model.",
  model_mismatch:
    "The provider answered with a different model. Paws does not accept a silent fallback.",
  rate_limited: "The provider is limiting requests or the key is out of quota. Try again later.",
  billing: "The provider refused the request for billing or credit reasons.",
  timeout: "The provider did not answer within the configured timeout.",
  unreachable: "Paws could not reach the provider.",
  provider_error: "The provider failed to answer. Try again later.",
  bad_response: "The provider sent a response Paws could not read.",
};

export type ProviderSpec = {
  id: ModelProvider;
  label: string;
  endpoint: string;
  privacy: string;
  keyPrefix: string | null;
};

export const PROVIDER_SPECS: Record<ModelProvider, ProviderSpec> = {
  anthropic: {
    id: "anthropic",
    label: "Anthropic",
    endpoint: "https://api.anthropic.com/v1/messages",
    privacy:
      "Requests go to the Anthropic API under your organization's commercial terms and retention settings.",
    keyPrefix: "sk-ant-",
  },
  openai: {
    id: "openai",
    label: "OpenAI",
    endpoint: "https://api.openai.com/v1/chat/completions",
    privacy: "Every request sets store to false, so OpenAI keeps no stored completion.",
    keyPrefix: null,
  },
  openrouter: {
    id: "openrouter",
    label: "OpenRouter",
    endpoint: "https://openrouter.ai/api/v1/chat/completions",
    privacy:
      "Every request denies data collection and fallbacks; zero data retention restricts routing to ZDR endpoints.",
    keyPrefix: "sk-or-",
  },
};

export const CHECK_TOOL = "paws_connection_check";

export type CheckRequest = {
  provider: ModelProvider;
  model: string;
  key: string;
  zeroDataRetention: boolean;
  timeoutMs: number;
};

export type CheckOutcome = { ok: true } | { ok: false; failure: CheckFailure };

const PROMPT = `Call the ${CHECK_TOOL} tool with ok set to true.`;
const SCHEMA = {
  type: "object",
  properties: { ok: { type: "boolean" } },
  required: ["ok"],
  additionalProperties: false,
};
const DESCRIPTION = "Confirms that Paws can call tools on this model.";
const ERROR_TEXT_LIMIT = 4096;

export function checkPolicy(provider: ModelProvider, zeroDataRetention: boolean): string {
  const spec = PROVIDER_SPECS[provider];
  const privacy =
    provider === "openai"
      ? "store=false"
      : provider === "openrouter"
        ? `data_collection=deny,allow_fallbacks=false${zeroDataRetention ? ",zdr=true" : ""}`
        : "terms";
  return `v1 ${spec.endpoint} ${privacy}`;
}

export function checkModelId(provider: ModelProvider, model: string): string | null {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,199}$/.test(model))
    return "Enter the provider's exact model ID.";
  if (provider === "openrouter") {
    if (!/^[a-z0-9][a-z0-9._-]*\/[A-Za-z0-9]/.test(model))
      return "Enter an OpenRouter model ID with its vendor, such as vendor/model.";
    if (model.startsWith("openrouter/"))
      return "OpenRouter's routers pick a model for you. Enter one explicit model.";
  } else if (model.includes("/")) return "Enter the model ID without a vendor prefix.";
  return null;
}

export function keyProvider(key: string): ModelProvider | null {
  for (const spec of Object.values(PROVIDER_SPECS))
    if (spec.keyPrefix !== null && key.startsWith(spec.keyPrefix)) return spec.id;
  return null;
}

function requestFor(input: CheckRequest): { headers: Record<string, string>; body: unknown } {
  const json = { "content-type": "application/json" };
  if (input.provider === "anthropic")
    return {
      headers: { ...json, "x-api-key": input.key, "anthropic-version": "2023-06-01" },
      body: {
        model: input.model,
        max_tokens: 256,
        tools: [{ name: CHECK_TOOL, description: DESCRIPTION, input_schema: SCHEMA }],
        tool_choice: { type: "tool", name: CHECK_TOOL },
        messages: [{ role: "user", content: PROMPT }],
      },
    };
  const common = {
    model: input.model,
    tools: [
      {
        type: "function",
        function: { name: CHECK_TOOL, description: DESCRIPTION, parameters: SCHEMA },
      },
    ],
    tool_choice: { type: "function", function: { name: CHECK_TOOL } },
    messages: [{ role: "user", content: PROMPT }],
  };
  const headers = { ...json, authorization: `Bearer ${input.key}` };
  if (input.provider === "openai")
    return { headers, body: { ...common, max_completion_tokens: 1024, store: false } };
  return {
    headers,
    body: {
      ...common,
      max_tokens: 1024,
      provider: {
        data_collection: "deny",
        allow_fallbacks: false,
        require_parameters: true,
        ...(input.zeroDataRetention ? { zdr: true } : {}),
      },
    },
  };
}

type Json = Record<string, unknown>;
const record = (value: unknown): Json | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : null;

function calledTool(provider: ModelProvider, body: Json): boolean {
  if (provider === "anthropic")
    return (
      Array.isArray(body.content) &&
      body.content.some((part) => {
        const block = record(part);
        return block?.type === "tool_use" && block.name === CHECK_TOOL;
      })
    );
  const choice = Array.isArray(body.choices) ? record(body.choices[0]) : null;
  const message = record(choice?.message);
  return (
    Array.isArray(message?.tool_calls) &&
    message.tool_calls.some((call) => record(record(call)?.function)?.name === CHECK_TOOL)
  );
}

// Only a dated snapshot of the requested model counts as the same model; any other suffix,
// such as a smaller sibling or a `:free` variant, is a different model.
const SNAPSHOT_SUFFIX = /^-(\d{4}-\d{2}-\d{2}|\d{8})$/;

export function sameModel(requested: string, answered: unknown): boolean {
  if (typeof answered !== "string") return false;
  if (answered === requested) return true;
  return answered.startsWith(requested) && SNAPSHOT_SUFFIX.test(answered.slice(requested.length));
}

async function errorText(response: Response): Promise<string> {
  const text = await response.text().catch(() => "");
  return text.slice(0, ERROR_TEXT_LIMIT);
}

const BILLING = /credit balance|insufficient[ _](credits|quota|funds)|billing|payment required/i;
const UNKNOWN_MODEL =
  /model[ _]not[ _]found|(unknown|invalid|unsupported) model|not a valid model|model\b[^.]{0,80}\b(does not exist|not found|is not available)|no such model/i;
const TOOLS_UNSUPPORTED =
  /(does not|doesn't|not) support (tools|tool[ _]use|tool calls|function[ _]calling)|tools? (are|is) not supported|no endpoints found that support tool/i;

async function failureFor(response: Response): Promise<CheckFailure> {
  const status = response.status;
  if (status === 401) return "rejected_key";
  if (status === 402) return "billing";
  if (status === 403) return "forbidden";
  if (status === 408 || status === 504) return "timeout";
  if (status === 429) return "rate_limited";
  if (status === 400 || status === 404 || status === 422) {
    const text = await errorText(response);
    if (BILLING.test(text)) return "billing";
    if (UNKNOWN_MODEL.test(text)) return "unknown_model";
    if (TOOLS_UNSUPPORTED.test(text)) return "tools_unsupported";
    return status === 404 ? "unknown_model" : "provider_error";
  }
  return "provider_error";
}

const timedOut = (error: unknown) =>
  error instanceof DOMException && (error.name === "TimeoutError" || error.name === "AbortError");

export async function runConnectionCheck(
  input: CheckRequest,
  fetch: ModelFetch,
): Promise<CheckOutcome> {
  const { headers, body } = requestFor(input);
  const signal = AbortSignal.timeout(input.timeoutMs);
  let response: Response;
  try {
    response = await fetch(PROVIDER_SPECS[input.provider].endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      redirect: "error",
      signal,
    });
  } catch (error) {
    return { ok: false, failure: timedOut(error) || signal.aborted ? "timeout" : "unreachable" };
  }
  try {
    if (!response.ok) return { ok: false, failure: await failureFor(response) };
    const parsed = record(await response.json());
    if (parsed === null) return { ok: false, failure: "bad_response" };
    if (input.provider === "openrouter" && !sameModel(input.model, parsed.model))
      return { ok: false, failure: "model_mismatch" };
    return calledTool(input.provider, parsed)
      ? { ok: true }
      : { ok: false, failure: "no_tool_call" };
  } catch (error) {
    return {
      ok: false,
      failure: timedOut(error) || signal.aborted ? "timeout" : "bad_response",
    };
  }
}

export type FakeModelCall = {
  url: string;
  headers: Record<string, string>;
  body: Json;
};

export type FakeModelReply =
  | { kind: "tool_call"; model?: string }
  | { kind: "text"; model?: string }
  | { kind: "error"; status: number; message: string }
  | { kind: "hang" }
  | { kind: "network" };

export type FakeModelProvider = {
  fetch: ModelFetch;
  calls: FakeModelCall[];
  reply(next: FakeModelReply): void;
};

function fakeBody(provider: ModelProvider, model: string, toolCall: boolean): Json {
  if (provider === "anthropic")
    return {
      type: "message",
      model,
      content: toolCall
        ? [{ type: "tool_use", id: "toolu_fake", name: CHECK_TOOL, input: { ok: true } }]
        : [{ type: "text", text: "ok" }],
    };
  return {
    model,
    choices: [
      {
        message: toolCall
          ? {
              role: "assistant",
              tool_calls: [
                {
                  id: "call_fake",
                  type: "function",
                  function: { name: CHECK_TOOL, arguments: '{"ok":true}' },
                },
              ],
            }
          : { role: "assistant", content: "ok" },
      },
    ],
  };
}

export function fakeModelProvider(
  initial: FakeModelReply = { kind: "tool_call" },
): FakeModelProvider {
  let next = initial;
  const calls: FakeModelCall[] = [];
  return {
    calls,
    reply(reply) {
      next = reply;
    },
    async fetch(url, init) {
      const body = JSON.parse(String(init.body)) as Json;
      calls.push({ url, headers: { ...(init.headers as Record<string, string>) }, body });
      const provider = MODEL_PROVIDERS.find((id) => PROVIDER_SPECS[id].endpoint === url);
      if (provider === undefined) throw new TypeError(`fetch failed: ${url}`);
      const reply = next;
      if (reply.kind === "network") throw new TypeError("fetch failed");
      if (reply.kind === "hang")
        return new Promise<Response>((_, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        });
      if (reply.kind === "error")
        return Response.json({ error: { message: reply.message } }, { status: reply.status });
      const model = reply.model ?? String(body.model);
      return Response.json(fakeBody(provider, model, reply.kind === "tool_call"));
    },
  };
}
