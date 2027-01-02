import { z } from "zod";
import type { InferenceProtocol } from "../core";
import { offeredToolTypes, type InferenceProvider } from "../plugins";
import type { NoRoom, RequestHold, TakeParts } from "./memory";

const MAX_PARTS = 100_000;
const NAME_CHARACTERS_PER_PART = 32;

const PATHS: ReadonlyMap<string, InferenceProtocol> = new Map([
  ["v1/messages", "anthropic-messages"],
  ["v1/messages/count_tokens", "anthropic-messages"],
  ["responses", "openai-responses"],
  ["chat/completions", "openai-chat"],
]);

/* Security: The path is compared as it came, so an encoded or dotted one never passes. */
export function protocolOfCall(path: string, query: URLSearchParams): InferenceProtocol | null {
  const protocol = PATHS.get(path) ?? null;
  const known = protocol === "anthropic-messages" ? ["beta"] : [];
  return [...query.keys()].every((name) => known.includes(name)) ? protocol : null;
}

// Why: A service reads null as a field that isn't there.
const unset = z.null().optional();
const modelName = z.string().min(1);

/* Security: These fields reach what the key's owner stored at the service, or other servers and models.
 * Responses are stored unless `store` is false.
 */
const REQUESTS = {
  "anthropic-messages": z
    .looseObject({
      model: modelName,
      mcp_servers: unset,
      container: unset,
      fallbacks: z.array(z.looseObject({ model: modelName })).nullish(),
    })
    .refine((body) => !body.fallbacks?.some((other) => other.model !== body.model), {
      path: ["fallbacks"],
    }),
  "openai-responses": z.looseObject({
    model: modelName,
    store: z.literal(false),
    background: unset,
    previous_response_id: unset,
    conversation: unset,
    prompt: unset,
  }),
  "openai-chat": z.looseObject({ model: modelName, store: z.literal(false).nullish() }),
} satisfies Record<InferenceProtocol, z.ZodType>;

// Security: `text` goes back to the runner, so it never repeats a value of the request.
export type RequestProblem = Readonly<{ kind: "refused" | NoRoom; text: string }>;
const refused = (text: string): RequestProblem => ({ kind: "refused", text });
const NO_ROOM: Record<NoRoom, RequestProblem> = {
  busy: { kind: "busy", text: "Paws is checking too many model calls. Try again." },
  "too-large": { kind: "too-large", text: "The request is too large." },
};
const NOT_JSON = refused("The body must be a JSON object in UTF-8.");

export type ModelRequest = Readonly<{
  protocol: InferenceProtocol;
  body: Uint8Array<ArrayBuffer>;
  hold: RequestHold;
  // Security: With a fixed model, the key pays for no other one.
  model?: string;
  provider: Pick<InferenceProvider, "refused">;
}>;

export function requestProblem(request: ModelRequest): RequestProblem | null {
  const problem = request.hold.check(request.body, (take) => checkBody(request, take));
  return typeof problem === "string" ? NO_ROOM[problem] : problem;
}

function checkBody({ protocol, body, model, provider }: ModelRequest, take: TakeParts) {
  let fields: Record<string, unknown>;
  try {
    const problem = scan(body, take);
    if (problem) return problem;
    fields = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body));
  } catch {
    return NOT_JSON;
  }
  const result = REQUESTS[protocol].safeParse(fields);
  if (!result.success) {
    // Invariant: A field that the schema names, never one from the request. Without one, it isn't an object.
    const field = result.error.issues[0]?.path[0];
    if (field === undefined) return NOT_JSON;
    return refused(`Paws doesn't accept this value of the field "${String(field)}".`);
  }
  if ((model ?? fields.model) !== fields.model) return refused("This key is for another model.");
  if (protocol === "openai-responses") {
    const offered = offeredToolTypes(fields);
    const tool = ["mcp", "file_search", "code_interpreter"].find((type) => offered.has(type));
    if (tool) return refused(`Paws doesn't accept the tool "${tool}".`);
  }
  const own = provider.refused?.(protocol, fields);
  return own ? refused(own) : null;
}

const [QUOTE, COMMA, BACKSLASH] = [0x22, 0x2c, 0x5c];
const [OBJECT, OBJECT_END, LIST, LIST_END] = [0x7b, 0x7d, 0x5b, 0x5d];

/* Invariant: The quote that ends a string. Each run of backslashes is counted once, so the work stays linear. */
function endOfString(bytes: Uint8Array, start: number) {
  let end = start;
  let before: number;
  do {
    end = bytes.indexOf(QUOTE, end + 1);
    if (end < 0) throw new SyntaxError("A string has no end.");
    before = end - 1;
    while (bytes[before] === BACKSLASH) before--;
  } while ((end - before) % 2 === 0);
  return end;
}

/* Security: Two readers can choose different values of a repeated field, so the service could see another
 * request than the one checked here. Only `JSON.parse` knows afterwards that the text is JSON.
 */
function scan(bytes: Uint8Array<ArrayBuffer>, take: TakeParts): RequestProblem | null {
  const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const open: (Set<string> | null)[] = [];
  let parts = 0;
  let nameNext = false;
  const count = (more: number) => {
    if ((parts += more) > MAX_PARTS) return refused("The request has too many fields and entries.");
    const room = take(more);
    return room && NO_ROOM[room];
  };
  for (let at = 0; at < bytes.length; at++) {
    const byte = bytes[at];
    if (byte === OBJECT) open.push(new Set());
    else if (byte === LIST) open.push(null);
    else if (byte === OBJECT_END || byte === LIST_END) open.pop();
    if (byte === OBJECT || byte === LIST || byte === COMMA) {
      const problem = count(1);
      if (problem) return problem;
      nameNext = Boolean(open.at(-1));
    }
    if (byte !== QUOTE) continue;
    const end = endOfString(bytes, at);
    if (nameNext) {
      const problem = count(Math.floor((end - at - 1) / NAME_CHARACTERS_PER_PART));
      if (problem) return problem;
      const names = open.at(-1)!;
      const name = JSON.parse(text.toString("utf8", at, end + 1)) as string;
      if (names.has(name)) return refused("The request names the same field twice.");
      names.add(name);
      nameNext = false;
    }
    at = end;
  }
  return null;
}
