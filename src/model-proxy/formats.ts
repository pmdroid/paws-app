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

type Body = Readonly<Record<string, unknown>>;
/* Security: What a parsed request takes depends more on its parts than on its size. Long texts and pictures are one
 * part each, so an agent's request stays far below this. A long name counts as several parts, because it is kept twice.
 */
export const MOST_PARTS = 100_000;
const NAME_PART = 32;

/* Security: Names what is wrong. The text goes to the agent, so it never repeats a value of the request. */
export class ModelRequestRefused extends Error {
  override readonly name = "ModelRequestRefused";
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}
const refuse = (why: string): never => {
  throw new ModelRequestRefused(why);
};
const refuseField = (field: string) =>
  refuse(`Paws doesn't pass requests on with \`${field}\` as it is here.`);

/* Security: Two readers can choose different values of a repeated field, so Paws could check one and the provider use
 * the other. Names are compared as they are read, because an escape can hide a repetition. This runs before the text is
 * parsed, so it also meets text that is no JSON.
 */
function checkText(text: string): number {
  const names: (Set<string> | null)[] = [];
  let atName = false;
  let parts = 0;
  for (let at = 0; at < text.length; at++) {
    const char = text.charCodeAt(at);
    if (char === 0x7b || char === 0x5b || char === 0x2c) parts++;
    if (parts > MOST_PARTS) refuse("The request has too many parts.");
    switch (char) {
      case 0x22: {
        const end = stringEnd(text, at);
        if (atName) {
          parts += Math.floor((end - at) / NAME_PART);
          if (parts > MOST_PARTS) refuse("The request has too many parts.");
          const name = JSON.parse(text.slice(at, end + 1)) as string;
          const seen = names.at(-1)!;
          if (seen.has(name)) refuse("The request has the same field twice.");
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
  return parts;
}

function stringEnd(text: string, start: number): number {
  for (let end = text.indexOf('"', start + 1); ; end = text.indexOf('"', end + 1)) {
    if (end === -1) return refuse("The request is not valid JSON.");
    let slashes = 0;
    while (text.charCodeAt(end - 1 - slashes) === 0x5c) slashes++;
    if (slashes % 2 === 0) return end;
  }
}

const AnyBody = z.record(z.string(), z.unknown());
const Model = z.looseObject({ model: z.string().min(1) });
const Tools = z.looseObject({ tools: z.array(z.unknown()).nullish() });
const Fallbacks = z
  .array(
    z.union([z.string(), z.looseObject({ model: z.string() }).transform(({ model }) => model)]),
  )
  .nullish();

function checkMessages(body: Body, model: string) {
  for (const field of ["mcp_servers", "container"])
    if (Object.hasOwn(body, field)) refuseField(field);
  const fallbacks = Fallbacks.safeParse(body.fallbacks);
  if (!fallbacks.success || fallbacks.data?.some((other) => other !== model))
    refuseField("fallbacks");
}

const HOSTED_TOOLS = ["mcp", "file_search", "code_interpreter"];

function checkResponses(body: Body) {
  // Why: OpenAI keeps an answer unless the request says no.
  if (body.store !== false) refuse("Paws passes this request on only with `store` set to false.");
  for (const field of ["background", "previous_response_id", "conversation", "prompt"])
    if (Object.hasOwn(body, field)) refuseField(field);
  const hosted = requestToolTypes(body).find((type) => HOSTED_TOOLS.includes(type));
  if (hosted) refuse(`Paws doesn't pass requests on with the tool \`${hosted}\`.`);
}

function checkChat(body: Body) {
  if (![undefined, null, false].includes(body.store as null)) refuseField("store");
}

/* Security: Only reads. What goes to the provider are the bytes that the agent sent. */
export function readModelRequest(
  protocol: InferenceProtocol,
  bytes: Uint8Array,
  only: string | null,
): { body: Body; parts: number } {
  let value: unknown;
  let parts: number;
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    parts = checkText(text);
    value = JSON.parse(text);
  } catch (error) {
    if (error instanceof ModelRequestRefused) throw error;
    // Security: The parser's message quotes the request.
    return refuse("The request is not valid JSON.");
  }
  const body = AnyBody.safeParse(value).data ?? refuse("The request is not a JSON object.");
  const model = Model.safeParse(body).data?.model ?? refuse("The request names no model.");
  if (only !== null && model !== only)
    refuse("This work may use only the model that Paws chose for it.");
  if (!Tools.safeParse(body).success) refuseField("tools");
  if (protocol === "anthropic-messages") checkMessages(body, model);
  else if (protocol === "openai-responses") checkResponses(body);
  else checkChat(body);
  return { body, parts };
}
