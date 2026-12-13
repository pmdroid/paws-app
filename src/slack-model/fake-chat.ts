import { MODEL_PROVIDERS, PROVIDER_SPECS, type ModelFetch, type ModelProvider } from "./providers";

type Json = Record<string, unknown>;

export type FakeChatToolCall = { id: string; name: string; args: Record<string, unknown> };
export type FakeChatUsage = { input: number; output: number };

export type FakeChatReply =
  | {
      kind: "text";
      text: string;
      model?: string;
      usage?: FakeChatUsage;
      finish?: "stop" | "length";
    }
  | {
      kind: "tools";
      calls: FakeChatToolCall[];
      text?: string;
      model?: string;
      usage?: FakeChatUsage;
    }
  | { kind: "error"; status: number; message?: string }
  | { kind: "network" }
  | { kind: "reset" }
  | { kind: "hang" };

export type FakeChatCall = {
  provider: ModelProvider;
  url: string;
  headers: Record<string, string>;
  body: Json;
};

export type FakeChatTransport = {
  fetch: ModelFetch;
  calls: FakeChatCall[];
};

const DEFAULT_USAGE: FakeChatUsage = { input: 100, output: 20 };

function anthropicBody(reply: FakeChatReply & { kind: "text" | "tools" }, model: string): Json {
  const usage = reply.usage ?? DEFAULT_USAGE;
  const content: Json[] = [];
  if (reply.kind === "text" || reply.text) content.push({ type: "text", text: reply.text });
  if (reply.kind === "tools")
    for (const call of reply.calls)
      content.push({ type: "tool_use", id: call.id, name: call.name, input: call.args });
  return {
    id: "msg_fake",
    type: "message",
    role: "assistant",
    model,
    content,
    stop_reason:
      reply.kind === "tools" ? "tool_use" : reply.finish === "length" ? "max_tokens" : "end_turn",
    stop_sequence: null,
    usage: { input_tokens: usage.input, output_tokens: usage.output },
  };
}

function chatBody(reply: FakeChatReply & { kind: "text" | "tools" }, model: string): Json {
  const usage = reply.usage ?? DEFAULT_USAGE;
  const message: Json =
    reply.kind === "text"
      ? { role: "assistant", content: reply.text }
      : {
          role: "assistant",
          content: reply.text ?? null,
          tool_calls: reply.calls.map((call) => ({
            id: call.id,
            type: "function",
            function: { name: call.name, arguments: JSON.stringify(call.args) },
          })),
        };
  return {
    id: "chatcmpl-fake",
    object: "chat.completion",
    created: 0,
    model,
    choices: [
      {
        index: 0,
        message,
        finish_reason:
          reply.kind === "tools" ? "tool_calls" : reply.finish === "length" ? "length" : "stop",
      },
    ],
    usage: {
      prompt_tokens: usage.input,
      completion_tokens: usage.output,
      total_tokens: usage.input + usage.output,
    },
  };
}

function headersOf(init: RequestInit): Record<string, string> {
  const headers: Record<string, string> = {};
  new Headers(init.headers).forEach((value, name) => {
    headers[name] = value;
  });
  return headers;
}

export function fakeChatTransport(
  respond: (call: FakeChatCall, index: number) => FakeChatReply | Promise<FakeChatReply>,
): FakeChatTransport {
  const calls: FakeChatCall[] = [];
  return {
    calls,
    async fetch(url, init) {
      const provider = MODEL_PROVIDERS.find((id) => PROVIDER_SPECS[id].endpoint === url);
      if (provider === undefined) throw new TypeError(`fetch failed: ${url}`);
      const call = {
        provider,
        url,
        headers: headersOf(init),
        body: JSON.parse(String(init.body)) as Json,
      };
      calls.push(call);
      const reply = await respond(call, calls.length - 1);
      init.signal?.throwIfAborted();
      if (reply.kind === "network") throw new TypeError("fetch failed");
      if (reply.kind === "hang")
        return new Promise<Response>((_, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        });
      if (reply.kind === "error")
        return Response.json(
          {
            type: "error",
            error: { type: "error", message: reply.message ?? `status ${reply.status}` },
          },
          { status: reply.status },
        );
      if (reply.kind === "reset")
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"id":"partial'));
              controller.error(new TypeError("terminated"));
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      const model = reply.model ?? String(call.body.model);
      return Response.json(
        provider === "anthropic" ? anthropicBody(reply, model) : chatBody(reply, model),
      );
    },
  };
}
