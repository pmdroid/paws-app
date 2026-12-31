import { journal } from "../journal";
import type { NeedsControl, PluginMember } from "../plugins";
import { bounded } from "./bounded";
import type { NotReady, OwnExtensions } from "./own";

const ANSWER_BYTES = 2 * 1024 * 1024;
/* Security: What a plugin sees of a request's headers. No token, cookie, address or proxy header is among them. */
const PASSED = /^(?:accept|content-type|last-event-id|mcp-[a-z0-9-]{1,60})$/;
const ANSWERS = new Set(["application/json", "text/event-stream"]);
/* Security: These would send the client to another sign-in or address in Paws' name. */
const refusedStatus = (status: number) =>
  status < 200 || (status >= 300 && status < 400) || status === 401 || status === 407;

export type RequestPlugin = Readonly<{ name: string; label: string }>;
export interface SignedInRequests {
  /* Invariant: The installed plugins that answer requests from outside, also the ones a workspace turned off. */
  list(): readonly RequestPlugin[];
  /* Why: Settings › Connections says why a connection gets no answers. */
  states(
    workspaceId: string,
  ): Promise<readonly (RequestPlugin & Readonly<{ state: "running" | NotReady }>)[]>;
  /* Invariant: Null when the plugin is missing, off or not set up in this workspace. `received` holds a body that Paws already read, and its signal ends the call. */
  answer(
    call: Readonly<{ workspaceId: string; name: string; member: PluginMember }>,
    received: Request,
  ): Promise<Response | NeedsControl | null>;
}

const failed = (status: 502 | 504, description: string) =>
  Response.json(
    { error: status === 504 ? "timeout" : "plugin_failed", error_description: description },
    { status, headers: { "cache-control": "no-store" } },
  );

async function textOf(response: Response): Promise<string | null> {
  if (response.body === null) return "";
  const decoder = new TextDecoder();
  let [text, size] = ["", 0];
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > ANSWER_BYTES) return null;
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

/* Security: A new answer with only the status, the kind of content and the text, so no cookie, redirect, web page or sign-in header of a plugin reaches the client under Paws' address. */
async function cleaned(response: Response, secrets: readonly string[]): Promise<Response | null> {
  if (refusedStatus(response.status)) return null;
  const text = await textOf(response);
  if (text === null || secrets.some((secret) => secret !== "" && text.includes(secret)))
    return null;
  const headers = { "cache-control": "no-store" };
  if (text === "") return new Response(null, { status: response.status, headers });
  const type = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (!ANSWERS.has(type)) return null;
  return new Response(text, {
    status: response.status,
    headers: { ...headers, "content-type": type, "x-content-type-options": "nosniff" },
  });
}

export function createSignedInRequests(own: OwnExtensions, stop: AbortSignal): SignedInRequests {
  const taking = () =>
    own.list().flatMap((installed) => {
      const { definition, requests } = installed.extension;
      return requests ? [{ installed, name: definition.name, requests }] : [];
    });
  return {
    list: () => taking().map(({ name, installed: { label } }) => ({ name, label })),
    states: (workspaceId) =>
      Promise.all(
        taking().map(async ({ name, installed }) => {
          const ready = await own.ready(workspaceId, installed);
          return {
            ...{ name, label: installed.label },
            state: typeof ready === "string" ? ready : ("running" as const),
          };
        }),
      ),
    async answer({ workspaceId, name, member }, received) {
      const part = taking().find((plugin) => plugin.name === name);
      if (!part) return null;
      const ready = await own.ready(workspaceId, part.installed);
      if (typeof ready === "string") return null;
      const signal = AbortSignal.any([stop, received.signal]);
      const { origin, pathname } = new URL(received.url);
      const request = new Request(`${origin}${pathname}`, {
        method: received.method,
        headers: [...received.headers].filter(([header]) => PASSED.test(header)),
        ...(received.body === null ? {} : { body: await received.arrayBuffer() }),
        signal,
      });
      const secrets: string[] = [];
      const call = { workspaceId, place: { repository: null }, values: ready.values, signal };
      const paws = own.pawsOf(part.installed, call, secrets);
      try {
        return await bounded(signal, async () => {
          const answer = await part.requests(Object.freeze({ ...paws, member }), request);
          if (!(answer instanceof Response)) return { needs: "control" };
          return (
            (await cleaned(answer, secrets)) ??
            failed(502, "The plugin gave an answer that Paws doesn't pass on.")
          );
        });
      } catch {
        // Security: The plugin's own words can quote the request, so only its name is written down.
        journal(`extension_requests plugin=${name} result=failed`);
        return signal.aborted
          ? failed(504, "Paws took too long.")
          : failed(502, "The plugin failed.");
      }
    },
  };
}
