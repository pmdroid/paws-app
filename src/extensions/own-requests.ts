import { journal } from "../journal";
import { createBodyReader } from "../webhook-body";
import { bounded } from "./bounded";
import type { OwnExtensions } from "./own";

const REQUEST_MS = 20_000;
const REQUEST_BYTES = 1024 * 1024;
const body = createBodyReader({ slots: 8, maxBufferedBytes: 8 * REQUEST_BYTES });
const refused = () => new Response(null, { status: 401 });

export function requestPart(own: OwnExtensions, name: string) {
  const installed = own
    .list()
    .find(({ extension: { definition, request } }) => request && definition.name === name);
  const request = installed?.extension.request;
  return installed && request ? { installed, request } : undefined;
}

/* Security: Anyone can send a message to this address. A plugin that is off, has no settings or doesn't know the signature gives the same answer, and nothing of a message reaches the journal. */
export function createOwnRequests(own: OwnExtensions, stop: AbortSignal) {
  return async (workspaceId: string, name: string, request: Request): Promise<Response | null> => {
    const part = requestPart(own, name);
    if (!part) return null;
    const ready = await own.ready(workspaceId, part.installed);
    if (typeof ready === "string") return refused();
    const bytes = await body(request, REQUEST_BYTES);
    if (bytes instanceof Response) return bytes;
    const signal = AbortSignal.any([stop, AbortSignal.timeout(REQUEST_MS)]);
    const place = { repository: null };
    const call = { workspaceId, place, values: ready.values, signal };
    const paws = own.pawsOf(part.installed, call, []);
    const message = {
      ...{ headers: Object.fromEntries(request.headers), body: bytes },
      receivedAtMs: Date.now(),
    };
    try {
      const { verified, refused: reason } = await bounded(signal, () =>
        part.request(paws, message),
      );
      if (verified !== true) return refused();
      return reason
        ? Response.json({ error: String(reason).slice(0, 500) }, { status: 422 })
        : Response.json({ ok: true });
    } catch {
      // Security: The plugin's own words can quote the message, so only its name is written down.
      journal(`extension_request plugin=${name} result=failed`);
      return new Response(null, { status: 503 });
    }
  };
}
