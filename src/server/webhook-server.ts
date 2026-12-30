import { SETUP_PROVIDERS } from "../plugins";
import { issueWebhookInstance, type IssueIntake } from "../issue-intake";
import { journalCaught } from "../journal";
import { handleCodeHostWebhook, type ServerCodeHost } from "./code-host-webhook";

const LOOPBACK = "127.0.0.1";
const MAX_BODY_BYTES = 25 * 1024 * 1024;

export type WebhookReceivers = Readonly<{
  codeHost?: ServerCodeHost;
  issueIntake?: Pick<IssueIntake, "handleWebhook">;
  eventWebhook?: (workspace: string, name: string, request: Request) => Promise<Response>;
  webhooks: () => boolean;
}>;

export type WebhookServer = Readonly<{ port: number; stop: () => Promise<void> }>;

/* Security: Each receiver refuses a delivery without a valid signature. Null for a request that no receiver takes. */
export async function answerWebhook(
  request: Request,
  path: string,
  receivers: WebhookReceivers,
): Promise<Response | null> {
  if (request.method !== "POST") return null;
  if (path === "/webhooks/github") {
    if (!receivers.codeHost) return notFound();
    return handleCodeHostWebhook(request, receivers.codeHost, { enabled: receivers.webhooks() });
  }
  const event = /^\/webhooks\/events\/([a-zA-Z0-9_-]+)\/([a-z0-9-]+)$/.exec(path);
  if (event && receivers.eventWebhook)
    return receivers
      .eventWebhook(event[1]!, event[2]!, request)
      .catch(() => new Response(null, { status: 503 }));
  const instance = issueWebhookInstance(path);
  if (instance === null || !receivers.issueIntake) return null;
  try {
    return await receivers.issueIntake.handleWebhook(instance, request);
  } catch (error) {
    journalCaught(error, "serve.route.issueWebhook", null);
    return Response.json({ ok: false, reason: "unavailable" }, { status: 503 });
  }
}

/* Security: A local Paws has no sign-in, so its dashboard must stay closed from outside. A public address leads to this port instead. It has the signed webhooks and nothing else, whatever a request's headers say. */
export function startWebhookServer(
  port: number,
  receivers: WebhookReceivers,
  policy?: {
    permits: (path: string) => boolean;
    received: (path: string, receivedAt: number, deliveryId: string | null) => Promise<void>;
  },
): WebhookServer {
  const requests = new Set<Promise<Response>>();
  const server = Bun.serve({
    hostname: LOOPBACK,
    port,
    maxRequestBodySize: MAX_BODY_BYTES,
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (policy && !policy.permits(path)) return notFound();
      const receivedAt = Date.now();
      const answer = answerWebhook(request, path, receivers)
        .then(async (response) => {
          if (policy && response?.ok)
            await policy
              .received(
                path,
                receivedAt,
                request.headers.get(
                  path === "/webhooks/github"
                    ? "x-github-delivery"
                    : SETUP_PROVIDERS.tracker.name + "-delivery",
                ),
              )
              .catch((error: unknown) => journalCaught(error, "webhookServer.evidence", null));
          return response ?? notFound();
        })
        .finally(() => requests.delete(answer));
      requests.add(answer);
      return answer;
    },
    error(error: unknown) {
      journalCaught(error, "webhookServer.fetch", null);
      return new Response("Internal Server Error", { status: 500 });
    },
  });
  return {
    port: server.port!,
    async stop() {
      await server.stop(true);
      await Promise.allSettled([...requests]);
    },
  };
}

const notFound = () => new Response("not found", { status: 404 });
