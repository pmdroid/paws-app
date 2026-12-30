import type { IssueSource } from "../plugins";
import { createBodyReader } from "../webhook-body";

type SourceWebhookRouteOptions = {
  source: string;
  receive: NonNullable<IssueSource["receive"]>;
  workspaceFor: (organizationId: string | null) => Promise<string | null>;
  // Invariant: Null while the workspace has no connected installation.
  plugin: (request: Request, workspaceId: string) => Promise<Response | null>;
  setCursor: (name: string, cursorMs: number) => Promise<void>;
  now?: () => number;
};

const MAX_BODY_BYTES = 1024 * 1024;
const readBody = createBodyReader({ slots: 16 });

// Why: A verified delivery with no connected destination gets 503 so the sender can retry.
export function createSourceWebhookRoute(options: SourceWebhookRouteOptions) {
  const now = options.now ?? Date.now;
  return async function route(request: Request): Promise<Response> {
    // Security: Refuse malformed headers before granting a slot to read the body.
    if (
      !request.headers.get(`${options.source}-delivery`) ||
      !/^[0-9a-f]{64}$/i.test(request.headers.get(`${options.source}-signature`) ?? "")
    )
      return new Response(null, { status: 401 });
    const read = await readBody(request, MAX_BODY_BYTES);
    if (read instanceof Response) return read;
    const bytes: Uint8Array<ArrayBuffer> = new Uint8Array(read);
    const receivedAt = now();
    const replay = () =>
      new Request(request.url, { method: request.method, headers: request.headers, body: bytes });
    const delivery = await options.receive(replay());
    if (!delivery) return new Response(null, { status: 401 });
    const workspaceId = await options.workspaceFor(delivery.accountId);
    if (workspaceId === null) return new Response(null, { status: 503 });
    const accepted = await options.plugin(replay(), workspaceId);
    if (!accepted?.ok) return accepted ?? new Response(null, { status: 503 });
    /* Why: The health check and the disabled-webhook warning read these cursors to check that the source reaches Paws. A delivery that skipped them would read as silence. */
    await options.setCursor(`${options.source}:webhook`, receivedAt);
    if (delivery.session) await options.setCursor(`${options.source}:webhook-session`, receivedAt);
    return accepted;
  };
}
