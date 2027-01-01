import { z } from "zod";
import type { InferenceProtocol } from "../core";
import { requestToolTypes } from "../plugins";

const PATHS: Readonly<Record<string, InferenceProtocol>> = {
  "v1/messages": "anthropic-messages",
  "v1/messages/count_tokens": "anthropic-messages",
  responses: "openai-responses",
  "chat/completions": "openai-chat",
};

export type ModelPath = Readonly<{ path: string; query: string; protocol: InferenceProtocol }>;

export function modelPath(path: string, query: string): ModelPath | null {
  const protocol = Object.hasOwn(PATHS, path) ? PATHS[path]! : null;
  if (!protocol) return null;
  const passes =
    query === "" ||
    (protocol === "anthropic-messages" && /^\?beta=[A-Za-z0-9_-]{1,64}$/.test(query));
  return passes ? { path, query, protocol } : null;
}

export type ModelRequest = Readonly<{ model: string; body: Readonly<Record<string, unknown>> }>;

/* Security: Names what is wrong. The text goes to the agent, so it never repeats a value of the request. */
export class ModelRequestRefused extends Error {
  override readonly name = "ModelRequestRefused";
}
const refuse = (why: string): never => {
  throw new ModelRequestRefused(why);
};
const refuseField = (field: string) =>
  refuse(`Paws doesn't pass requests on with \`${field}\` as it is here.`);

/* Security: Two readers can choose different values of a repeated field, so Paws could check one and the provider use
 * the other. Names are compared as they are read, because an escape can hide a repetition. The text is valid JSON.
 */
function repeatsField(text: string): boolean {
  const names: (Set<string> | null)[] = [];
  let atName = false;
  for (let at = 0; at < text.length; at++) {
    switch (text.charCodeAt(at)) {
      case 0x22: {
        const end = stringEnd(text, at);
        if (atName) {
          const name = JSON.parse(text.slice(at, end + 1)) as string;
          const seen = names.at(-1)!;
          if (seen.has(name)) return true;
          seen.add(name);
          atName = false;
        }
        at = end;
        break;
      }
      case 0x7b:
        names.push(new Set());
        atName = true;
        break;
      case 0x5b:
        names.push(null);
        atName = false;
        break;
      case 0x7d:
      case 0x5d:
        names.pop();
        atName = false;
        break;
      case 0x2c:
        atName = names.at(-1) !== null;
        break;
    }
  }
  return false;
}

function stringEnd(text: string, start: number): number {
  for (let end = text.indexOf('"', start + 1); ; end = text.indexOf('"', end + 1)) {
    let slashes = 0;
    while (text.charCodeAt(end - 1 - slashes) === 0x5c) slashes++;
    if (slashes % 2 === 0) return end;
  }
}

const Body = z.record(z.string(), z.unknown());
const Model = z.looseObject({ model: z.string().min(1) });
const Tools = z.looseObject({ tools: z.array(z.unknown()).nullish() });
const Fallbacks = z
  .array(
    z.union([z.string(), z.looseObject({ model: z.string() }).transform(({ model }) => model)]),
  )
  .nullish();

function checkMessages(body: ModelRequest["body"], model: string) {
  for (const field of ["mcp_servers", "container"])
    if (Object.hasOwn(body, field)) refuseField(field);
  const fallbacks = Fallbacks.safeParse(body.fallbacks);
  if (!fallbacks.success || fallbacks.data?.some((other) => other !== model))
    refuseField("fallbacks");
}

const HOSTED_TOOLS = ["mcp", "file_search", "code_interpreter"];

function checkResponses(body: ModelRequest["body"]) {
  // Why: OpenAI keeps an answer unless the request says no.
  if (body.store !== false) refuse("Paws passes this request on only with `store` set to false.");
  for (const field of ["background", "previous_response_id", "conversation", "prompt"])
    if (Object.hasOwn(body, field)) refuseField(field);
  const hosted = requestToolTypes(body).find((type) => HOSTED_TOOLS.includes(type));
  if (hosted) refuse(`Paws doesn't pass requests on with the tool \`${hosted}\`.`);
}

function checkChat(body: ModelRequest["body"]) {
  if (![undefined, null, false].includes(body.store as null)) refuseField("store");
}

/* Security: Only reads. What goes to the provider are the bytes that the agent sent. */
export function readModelRequest(
  protocol: InferenceProtocol,
  bytes: Uint8Array,
  only: string | null,
): ModelRequest {
  let value: unknown;
  let repeated: boolean;
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    value = JSON.parse(text);
    repeated = repeatsField(text);
  } catch {
    // Security: The parser's message quotes the request.
    return refuse("The request is not valid JSON.");
  }
  if (repeated) refuse("The request has the same field twice.");
  const body = Body.safeParse(value).data ?? refuse("The request is not a JSON object.");
  const model = Model.safeParse(body).data?.model ?? refuse("The request names no model.");
  if (only !== null && model !== only)
    refuse("This work may use only the model that Paws chose for it.");
  if (!Tools.safeParse(body).success) refuseField("tools");
  if (protocol === "anthropic-messages") checkMessages(body, model);
  else if (protocol === "openai-responses") checkResponses(body);
  else checkChat(body);
  return { model, body };
}
