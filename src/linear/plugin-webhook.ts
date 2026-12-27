import { journalCaught } from "../journal";
import {
  type AcceptedLinearEvent,
  parseAgentEvent,
  verifyLinearDelivery,
  WEBHOOK_CURSOR,
  WEBHOOK_SESSION_CURSOR,
} from "../../packages/plugin-linear/src/linear";
import { createBodyReader } from "../webhook-body";

type LinearWebhookRouteOptions = {
  membersChanged?: (event: AcceptedLinearEvent) => Promise<unknown>;
  /* Security: The old webhook secret and the secrets of the plugin's installs. A delivery signed with any of them is passed on, and the plugin checks it again with its own secret. */
  webhookSecrets: () => Promise<readonly (string | null)[]>;
  workspaceFor: (organizationId: string | null) => Promise<string | null>;
  /* Invariant: The plugin's handler for the workspace's Linear install, or null while that install isn't connected. */
  plugin: (request: Request, workspaceId: string) => Promise<Response | null>;
  setCursor: (name: string, cursorMs: number) => Promise<void>;
  now?: () => number;
};

const MAX_BODY_BYTES = 1024 * 1024;
const readBody = createBodyReader({ slots: 16 });

// Why: `/webhooks/linear` keeps its address and goes straight to the Linear plugin. A delivery the plugin can't take yet gets 503, so Linear sends it again and nothing is lost.
export function createLinearWebhookRoute(options: LinearWebhookRouteOptions) {
  const now = options.now ?? Date.now;
  return async function route(request: Request): Promise<Response> {
    const signature = request.headers.get("linear-signature");
    const deliveryId = request.headers.get("linear-delivery");
    // Security: Anyone can reach this address, so a delivery without a well-formed signature is refused before its body is read.
    if (!signature || !/^[0-9a-f]{64}$/i.test(signature) || !deliveryId)
      return new Response(null, { status: 401 });
    const read = await readBody(request, MAX_BODY_BYTES);
    if (read instanceof Response) return read;
    const bytes: Uint8Array<ArrayBuffer> = new Uint8Array(read);
    const receivedAt = now();
    const secrets = await options.webhookSecrets();
    if (
      !secrets.some(
        (secret) => verifyLinearDelivery({ signature, secret, rawBody: bytes, now: receivedAt }).ok,
      )
    )
      return new Response(null, { status: 401 });
    const raw = Buffer.from(bytes).toString("utf8");
    const event = parseAgentEvent(raw, deliveryId, receivedAt);
    if (event === null) return new Response(null, { status: 401 });
    const workspaceId = await options.workspaceFor(organizationOf(raw));
    if (workspaceId === null) return new Response(null, { status: 503 });
    const replay = new Request(request.url, {
      method: request.method,
      headers: request.headers,
      body: bytes,
    });
    /* Why: The health check and the disabled-webhook warning read these cursors to tell that Linear reaches Paws. A delivery that skipped them would read as silence. */
    await options.setCursor(WEBHOOK_CURSOR, receivedAt);
    if (event.action !== "other") await options.setCursor(WEBHOOK_SESSION_CURSOR, receivedAt);
    // Security: Someone removed from Linear loses access now, not at the daily member check.
    await options.membersChanged?.(event);
    return (await options.plugin(replay, workspaceId)) ?? new Response(null, { status: 503 });
  };
}

function organizationOf(raw: string): string | null {
  try {
    const payload: unknown = JSON.parse(raw);
    if (typeof payload !== "object" || payload === null) return null;
    const id = (payload as Record<string, unknown>)["organizationId"];
    return typeof id === "string" ? id : null;
  } catch (caught) {
    journalCaught(caught, "linear.webhookRoute.organization", null);
    return null;
  }
}
