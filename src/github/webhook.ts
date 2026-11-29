import { journalCaught } from "../journal";
import { readWebhookBody } from "../webhook-body";
import { createHmac, timingSafeEqual } from "node:crypto";

export type SignatureCheck =
  | { ok: true }
  | {
      ok: false;
      reason: "missing_signature" | "missing_secret" | "invalid_signature";
    };

export type GitHubWebhook = {
  accept: (delivery: { deliveryId: string; event: string; payload: string }) => Promise<unknown>;
};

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

export async function handleGitHubWebhook(
  request: Request,
  secret: string | null | readonly string[],
  inbox?: GitHubWebhook,
  reload?: () => Promise<readonly string[]>,
): Promise<Response> {
  const secrets = (typeof secret === "string" ? [secret] : (secret ?? [])).filter(Boolean);
  const signature = request.headers.get("x-hub-signature-256");
  if (!signature || !secrets.length) {
    return Response.json(
      { ok: false, reason: !signature ? "missing_signature" : "missing_secret" },
      { status: 401 },
    );
  }
  if (!/^sha256=[a-f0-9]{64}$/.test(signature))
    return Response.json({ ok: false, reason: "invalid_signature" }, { status: 401 });
  const body = await readWebhookBody(request, 25 * 1024 * 1024);
  if (body instanceof Response) return body;
  const verified = (keys: readonly string[]) =>
    keys.some((key) => checkGitHubSignature({ signature, secret: key, body }).ok);
  const reloaded = () =>
    reload?.().then(verified, (caught: unknown) => {
      journalCaught(caught, "webhook.handleGitHubWebhook.reload", null);
      return false;
    });
  if (!verified(secrets) && !(await reloaded()))
    return Response.json({ ok: false, reason: "invalid_signature" }, { status: 401 });
  const deliveryId = request.headers.get("x-github-delivery");
  const event = request.headers.get("x-github-event");
  if (!deliveryId || !event)
    return Response.json({ ok: false, reason: "missing_delivery" }, { status: 400 });
  const payload = Buffer.from(body).toString("utf8");
  try {
    JSON.parse(payload);
  } catch (caughtError1) {
    journalCaught(caughtError1, "webhook.handleGitHubWebhook.parse", null);
    return Response.json({ ok: false, reason: "invalid_payload" }, { status: 400 });
  }
  if (!inbox) return Response.json({ ok: false, reason: "inbox_unavailable" }, { status: 503 });
  try {
    await inbox.accept({ deliveryId, event, payload });
  } catch (caughtError2) {
    journalCaught(caughtError2, "webhook.handleGitHubWebhook.accept", null);
    return Response.json({ ok: false, reason: "inbox_unavailable" }, { status: 503 });
  }
  return Response.json({ ok: true });
}
