import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { z } from "zod";

export const model = "recursive/flint-v1.1:free";
const implementationTools = new Set([
  "Read",
  "Edit",
  "mcp__paws__list_checks",
  "mcp__paws__run_check",
]);

export async function openRouter(key: string, socket?: string, request = globalThis.fetch) {
  const api = "https://openrouter.ai/api/v1";
  const headers = { Authorization: "Bearer " + key, "Content-Type": "application/json" };
  async function usage() {
    const result = await request(api + "/key", {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    if (!result.ok) throw Error("OpenRouter key check failed, HTTP " + result.status);
    return z.object({ data: z.object({ usage: z.number() }) }).parse(await result.json()).data
      .usage;
  }
  const initial = await usage();
  const catalog = await request(api + "/models", {
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  const list = z.object({
    data: z.array(
      z.object({
        id: z.string(),
        supported_parameters: z.array(z.string()).nullish(),
        pricing: z.record(z.string(), z.unknown()),
      }),
    ),
  });
  const entry = list.parse(await catalog.json()).data.find((m) => m.id === model);
  assert(
    entry?.supported_parameters?.includes("tools") &&
      entry.pricing.prompt === "0" &&
      entry.pricing.completion === "0" &&
      Object.values(entry.pricing).every((v) => v === "0"),
    "Free tool model unavailable",
  );
  const token = randomUUID();
  const calls = { messages: 0, responses: 0, refused: 0, errors: [] as number[] };
  const tools: string[] = [];
  const observedRequests: Record<"messages" | "responses", string | null> = {
    messages: null,
    responses: null,
  };
  let remaining = 45;
  let toolRounds = 8;
  let reviewRounds = 6;
  const server = Bun.serve({
    ...(socket ? { unix: socket } : { hostname: "127.0.0.1", port: 0 }),
    maxRequestBodySize: 2_000_000,
    async fetch(req, listener) {
      listener.timeout(req, 120);
      const path = new URL(req.url).pathname;
      const endpoint =
        path === "/v1/messages" ? "messages" : path === "/v1/responses" ? "responses" : null;
      if (
        !endpoint ||
        req.method !== "POST" ||
        (req.headers.get("x-api-key") !== token &&
          req.headers.get("authorization") !== "Bearer " + token)
      )
        return new Response(null, { status: 403 });
      const data = z
        .looseObject({
          model: z.string(),
          tools: z
            .array(z.looseObject({ type: z.string().optional(), name: z.string().optional() }))
            .optional(),
        })
        .parse(await req.json());
      if (
        data.model !== model ||
        ["models", "plugins", "provider", "transforms", "route", "preset"].some((k) => k in data) ||
        data.tools?.some(
          (t: { type?: string }) =>
            t.type && !["function", "custom", "namespace", "tool_search"].includes(t.type),
        ) ||
        remaining-- <= 0
      ) {
        calls.refused++;
        return new Response(null, { status: 403 });
      }
      if (endpoint === "messages" && Array.isArray(data.messages)) {
        const messages = data.messages;
        const output = messages.at(-1)?.content;
        const input = messages.at(-2)?.content;
        if (Array.isArray(input) && Array.isArray(output)) {
          for (const part of input) {
            if (part?.type !== "tool_use" || !implementationTools.has(part.name)) continue;
            const result = output.find(
              (r) => r?.type === "tool_result" && r.tool_use_id === part.id,
            );
            if (!result) continue;
            const action = part.name + (result.is_error ? " failed" : " succeeded");
            tools.push(action);
            console.log("Tool", action);
          }
        }
      }
      if (endpoint === "messages" && data.tools) {
        data.tools = data.tools.filter((tool) => tool.name && implementationTools.has(tool.name));
        if (data.tools.length && toolRounds-- <= 0) {
          data.tools = [];
          delete data.tool_choice;
        }
      }
      if (endpoint === "responses") {
        if (data.tools?.length && reviewRounds-- <= 0) {
          data.tools = [];
          delete data.tool_choice;
          delete data.parallel_tool_calls;
        }
        data.max_output_tokens = Math.min(
          typeof data.max_output_tokens === "number" ? data.max_output_tokens : 2048,
          2048,
        );
      }
      const result = await request(api + "/" + endpoint, {
        method: "POST",
        headers: { ...headers, "anthropic-version": "2023-06-01" },
        redirect: "error",
        body: JSON.stringify(data),
        signal: AbortSignal.any([req.signal, AbortSignal.timeout(110000)]),
      });
      const body = socket && endpoint === "responses" ? await result.arrayBuffer() : result.body;
      console.log("Relay", endpoint, result.status);
      if (result.ok) {
        calls[endpoint]++;
        observedRequests[endpoint] = data.model;
      } else calls.errors.push(result.status);
      return new Response(body, {
        status: result.status,
        headers: {
          ...(socket ? { connection: "close" } : {}),
          "content-type": result.headers.get("content-type") ?? "application/json",
        },
      });
    },
    error: () => new Response(null, { status: 502 }),
  });
  return {
    token,
    url: socket ? "http://127.0.0.1:18080" : server.url.origin,
    async close() {
      await server.stop(true);
      const spent = (await usage()) - initial;
      console.log(JSON.stringify({ model, calls, spent }));
      return { model, observedRequests, calls, tools, spent };
    },
  };
}
