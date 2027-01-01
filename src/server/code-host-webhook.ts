import { refreshStoredSecrets } from "../credentials";
import { journalCaught } from "../journal";
import type {
  CodeHostContext,
  CodeHostDelivery,
  CodeHostPlugin,
  CodeHostWebhookResult,
  IssueWebhookRequest,
  CodeHostEvent,
} from "../plugins";
import { createBodyReader } from "../webhook-body";
import { throttleWebhookSecretRefresh } from "./webhook-secret-refresh";

const MAX_BODY = 25 * 1024 * 1024;
const readBody = createBodyReader({ slots: 16, maxBufferedBytes: 64 * 1024 * 1024 });
const refreshSecrets = throttleWebhookSecretRefresh(() => performance.now(), refreshStoredSecrets);

/* Invariant: The active code host and what Paws does with its events. */
export type ServerCodeHost = {
  plugin: CodeHostPlugin;
  context: CodeHostContext;
  check: (repository: string, access: "read" | "write", signal: AbortSignal) => Promise<boolean>;
  inbox?: {
    /* Invariant: Called for a verified event only. The same delivery twice has the effect of one. */
    accept: (delivery: CodeHostDelivery) => Promise<unknown>;
    confirmed?: (
      connection: string | null,
      deliveryId: string,
      receivedAt: number,
    ) => Promise<void>;
    issues?: (body: unknown, original: Request) => Promise<Response | null>;
    checks?: (id: string, event: CodeHostEvent) => Promise<void>;
    repositoriesChanged?: (connection: string | null) => Promise<unknown>;
  };
};

type Refused = Extract<CodeHostWebhookResult, { verified: false }>["reason"];
const refused: Partial<Record<Refused, [reason: string, status: number]>> = {
  bad_signature: ["invalid_signature", 401],
  bad_payload: ["invalid_payload", 400],
};

export async function handleCodeHostWebhook(
  request: Request,
  { plugin, context, inbox }: ServerCodeHost,
  options: { enabled: boolean; refresh?: () => Promise<void> },
): Promise<Response> {
  const answer = (reason: string, status: number) =>
    Response.json({ ok: false, reason }, { status });
  if (!plugin.webhook) return new Response("not found", { status: 404 });
  const shared = { headers: Object.fromEntries(request.headers), receivedAtMs: context.now() };
  // Why: Another server of this Paws can have changed the secret since this one read it.
  const verify = async (raw: IssueWebhookRequest, again: Refused) => {
    const result = await plugin.webhook!(context, raw);
    if (result.verified || result.reason !== again) return result;
    try {
      await (options.refresh ?? refreshSecrets)();
      return await plugin.webhook!(context, raw);
    } catch (error) {
      journalCaught(error, "code-host-webhook.refreshSecrets", null);
      return result;
    }
  };
  // Why: A request without a signature is refused before Paws reads its body.
  const early = await verify({ ...shared, body: new Uint8Array() }, "missing_secret");
  if (!early.verified && early.reason === "missing_secret" && !options.enabled)
    return new Response("not found", { status: 404 });
  if (!early.verified && early.reason.startsWith("missing_")) return answer(early.reason, 401);
  const body = await readBody(request, MAX_BODY);
  if (body instanceof Response) return body;
  const raw: IssueWebhookRequest = { ...shared, body };
  const result = await verify(raw, "bad_signature");
  if (!result.verified)
    return answer(...(refused[result.reason] ?? ([result.reason, 401] as const)));
  if (!result.deliveryId) return answer("missing_delivery", 400);
  if (result.ignored) return Response.json({ ok: true });
  if (!result.delivery || !inbox) return answer("inbox_unavailable", 503);
  const has = (kind: string) => result.events.some((event) => event.kind === kind);
  try {
    if (inbox.issues && has("issues")) {
      const { url, headers } = request;
      const original = new Request(url, { method: "POST", headers, body: Buffer.from(body) });
      const response = await inbox.issues(result.issueBody, original);
      if (response && !response.ok) return response;
    }
    await inbox.accept({
      ...result.delivery,
      deliveryId: result.deliveryId,
      connection: result.connection,
    });
    if (result.connection && inbox.checks)
      for (const event of result.events)
        if (event.kind === "checks") await inbox.checks(result.connection, event);
    if (has("repositories")) await inbox.repositoriesChanged?.(result.connection);
  } catch (error) {
    journalCaught(error, "code-host-webhook.accept", null);
    return answer("inbox_unavailable", 503);
  }
  // Security: Only a successful signature and durable intake can attest to this receiver.
  if (inbox.confirmed)
    await inbox
      .confirmed(result.connection, result.deliveryId, shared.receivedAtMs)
      .catch((error: unknown) => journalCaught(error, "code-host-webhook.confirmed", null));
  return Response.json({ ok: true });
}
