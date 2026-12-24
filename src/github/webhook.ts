import { journalCaught } from "../journal";
import { createBodyReader } from "../webhook-body";
import { createHmac, timingSafeEqual } from "node:crypto";

const readBody = createBodyReader({ slots: 16, maxBufferedBytes: 64 * 1024 * 1024 });

export type SignatureCheck =
  | { ok: true }
  | {
      ok: false;
      reason: "missing_signature" | "missing_secret" | "invalid_signature";
    };

export type GitHubDelivery = { deliveryId: string; event: string; payload: string; body?: unknown };

export type GitHubWebhook = {
  issues?: (body: unknown, request: Request) => Promise<Response | null>;
  accept: (delivery: GitHubDelivery) => Promise<unknown>;
};

export function deliveryBody(delivery: GitHubDelivery): unknown {
  return delivery.body !== undefined ? delivery.body : JSON.parse(delivery.payload);
}

export function checkGitHubSignature(input: {
  signature: string | null;
  secret: string | null;
  body?: Uint8Array;
}): SignatureCheck {
  if (!input.signature) return { ok: false, reason: "missing_signature" };
  if (!input.secret) return { ok: false, reason: "missing_secret" };
  if (!input.body || !/^sha256=[a-f0-9]{64}$/.test(input.signature))
    return { ok: false, reason: "invalid_signature" };
  const expected = `sha256=${createHmac("sha256", input.secret).update(input.body).digest("hex")}`;
  return timingSafeEqual(Buffer.from(input.signature), Buffer.from(expected))
    ? { ok: true }
    : { ok: false, reason: "invalid_signature" };
}

export function hasGitHubSignatureFormat(signature: string | null): signature is string {
  return signature !== null && /^sha256=[a-f0-9]{64}$/.test(signature);
}

export async function handleGitHubWebhook(
  request: Request,
  secret: string | null | readonly string[],
  inbox?: GitHubWebhook,
  refreshSecrets?: () => Promise<readonly string[]>,
): Promise<Response> {
  const secrets = (typeof secret === "string" ? [secret] : (secret ?? [])).filter(Boolean);
  const signature = request.headers.get("x-hub-signature-256");
  if (!signature || !secrets.length) {
    return Response.json(
      { ok: false, reason: !signature ? "missing_signature" : "missing_secret" },
      { status: 401 },
    );
  }
  if (!hasGitHubSignatureFormat(signature))
    return Response.json({ ok: false, reason: "invalid_signature" }, { status: 401 });
  const body = await readBody(request, 25 * 1024 * 1024);
  if (body instanceof Response) return body;
  const verifies = (key: string) => checkGitHubSignature({ signature, secret: key, body }).ok;
  let verified = secrets.some(verifies);
  if (!verified && refreshSecrets) {
    try {
      verified = (await refreshSecrets()).some(verifies);
    } catch (error) {
      journalCaught(error, "webhook.handleGitHubWebhook.refreshSecrets", null);
    }
  }
  if (!verified) return Response.json({ ok: false, reason: "invalid_signature" }, { status: 401 });
  const deliveryId = request.headers.get("x-github-delivery");
  const event = request.headers.get("x-github-event");
  if (!deliveryId || !event)
    return Response.json({ ok: false, reason: "missing_delivery" }, { status: 400 });
  const payload = Buffer.from(body).toString("utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch (caughtError1) {
    journalCaught(caughtError1, "webhook.handleGitHubWebhook.parse", null);
    return Response.json({ ok: false, reason: "invalid_payload" }, { status: 400 });
  }
  if (!inbox) return Response.json({ ok: false, reason: "inbox_unavailable" }, { status: 503 });
  try {
    if (event === "issues" && inbox.issues) {
      const response = await inbox.issues(
        parsed,
        new Request(request.url, {
          method: "POST",
          headers: request.headers,
          body: Buffer.from(body),
        }),
      );
      if (response && !response.ok) return response;
    }
    await inbox.accept({ deliveryId, event, payload, body: parsed });
  } catch (caughtError2) {
    journalCaught(caughtError2, "webhook.handleGitHubWebhook.accept", null);
    return Response.json({ ok: false, reason: "inbox_unavailable" }, { status: 503 });
  }
  return Response.json({ ok: true });
}
