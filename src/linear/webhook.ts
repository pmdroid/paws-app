import { journalCaught } from "../journal";
import { createBodyReader } from "../webhook-body";
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  activityKey,
  deliveryKey,
  promptMetadata,
  sessionCreatedKey,
  type AcceptedLinearEvent,
  type LinearEventAction,
} from "./events";
import { webhookCommentEvent } from "./comments";
import { flightsFor, isPawsStop } from "./event-dispatch";
import type { InboxStore } from "./inbox";
import type { IntakeQueue } from "./intake-queue";
import { isRecord, readNumber, readString } from "./read";

const readBody = createBodyReader({ slots: 16 });

export const TIMESTAMP_WINDOW_MS = 60_000;

/** How long one instance holds an unhandled event it is delivering. */
const DELIVERY_LEASE_MS = 2 * 60_000;

export type SignatureCheck =
  | { ok: true }
  | {
      ok: false;
      reason:
        | "missing_signature"
        | "missing_secret"
        | "bad_signature"
        | "stale_timestamp"
        | "missing_timestamp";
    };

type SignatureInput = {
  signature: string | null;
  secret: string | null;
  rawBody: string | Uint8Array;
};

export type LinearWebhookDeps = {
  store: InboxStore;
  onEvent?: (event: AcceptedLinearEvent) => void | boolean | Promise<void | boolean>;
  /** Takes `created` and `prompted` events. The handler only records them and wakes it. */
  intake?: IntakeQueue;
  now?: () => number;
};

export const WEBHOOK_CURSOR = "linear:webhook";

export const WEBHOOK_MISSED_CURSOR = "linear:webhook-missed";

export const WEBHOOK_SESSION_CURSOR = "linear:webhook-session";

/** When the last signed, well-formed delivery reached this inbox. Null before the first one. */
export function lastVerifiedWebhookMs(store: InboxStore): Promise<number | null> {
  return store.getCursor(WEBHOOK_CURSOR);
}

/** When the last verified session delivery (created, prompted or stop) arrived. */
export function lastVerifiedSessionWebhookMs(store: InboxStore): Promise<number | null> {
  return store.getCursor(WEBHOOK_SESSION_CURSOR);
}

function checkLinearHmac(input: SignatureInput): SignatureCheck {
  if (input.signature === null || input.signature.length === 0) {
    return { ok: false, reason: "missing_signature" };
  }
  if (input.secret === null || input.secret.length === 0) {
    return { ok: false, reason: "missing_secret" };
  }
  if (!/^[0-9a-f]{64}$/i.test(input.signature)) {
    return { ok: false, reason: "bad_signature" };
  }
  const computed = createHmac("sha256", input.secret).update(input.rawBody).digest();
  const provided = Buffer.from(input.signature, "hex");
  if (computed.length !== provided.length || !timingSafeEqual(computed, provided)) {
    return { ok: false, reason: "bad_signature" };
  }
  return { ok: true };
}

function checkLinearTimestamp(timestampMs: number | null, now: number): SignatureCheck {
  if (timestampMs === null) return { ok: false, reason: "missing_timestamp" };
  if (Math.abs(now - timestampMs) > TIMESTAMP_WINDOW_MS) {
    return { ok: false, reason: "stale_timestamp" };
  }
  return { ok: true };
}

/**
 * Verify, dedupe, commit, then 200. The follow-up (first activity, intake) is not awaited,
 * so the ack stays inside Linear's 5 second budget. With an intake queue, `created` and
 * `prompted` events post their first activity at once and wait for the queue's worker.
 */
export async function handleLinearWebhook(
  request: Request,
  secretSource: string | null | (() => Promise<string | null>),
  deps: LinearWebhookDeps | undefined = undefined,
): Promise<Response> {
  const signature = request.headers.get("linear-signature");
  if (signature === null || signature.length === 0) {
    return reject("missing_signature");
  }
  if (!/^[0-9a-f]{64}$/i.test(signature)) {
    return reject("bad_signature");
  }
  const secret = typeof secretSource === "function" ? await secretSource() : secretSource;
  if (secret === null || secret.length === 0) {
    return reject("missing_secret");
  }
  const bytes = await readBody(request, 1024 * 1024);
  if (bytes instanceof Response) return bytes;
  const verified = checkLinearHmac({ signature, secret, rawBody: bytes });
  if (!verified.ok) return reject(verified.reason);
  const deliveryId = request.headers.get("linear-delivery");
  const rawBody = bytes.toString("utf8");
  const timestampMs = readTimestamp(rawBody);
  const check = checkLinearTimestamp(timestampMs, deps?.now?.() ?? Date.now());
  if (!check.ok) return reject(check.reason);
  if (deliveryId === null || deliveryId.length === 0) return reject("missing_delivery");
  const event = parseAgentEvent(rawBody, deliveryId, timestampMs ?? Date.now());
  if (event === null) return reject("bad_payload");
  if (deps?.store === undefined) {
    return Response.json({ ok: false, reason: "not_persisted" }, { status: 500 });
  }
  await deps.store.setCursor(WEBHOOK_CURSOR, deps.now?.() ?? Date.now());
  if (event.action !== "other")
    await deps.store.setCursor(WEBHOOK_SESSION_CURSOR, deps.now?.() ?? Date.now());
  const committed = await deps.store.commit(event);
  if (deps.intake?.accepts(event)) {
    if (committed.inserted) deps.intake.arrive(event);
    else if (!committed.handled) deps.intake.wake();
  } else if (committed.inserted || !committed.handled) await schedule(deps, event);
  return Response.json({ ok: true, duplicate: !committed.inserted });
}

/**
 * Without `onEvent` (a web process) the committed row waits for a worker to deliver it.
 * Otherwise this lease the row before the response, so a worker replaying unhandled rows
 * cannot deliver it too, and delivery starts once the response is on its way.
 */
async function schedule(deps: LinearWebhookDeps, event: AcceptedLinearEvent): Promise<void> {
  if (deps.onEvent === undefined) return;
  const pending = flightsFor(deps.store);
  if (pending.has(event.dedupeKey)) return;
  pending.add(event.dedupeKey);
  const owner = `webhook:${crypto.randomUUID()}`;
  const now = deps.now?.() ?? Date.now();
  let claimed = false;
  try {
    claimed =
      (await deps.store.claim(event.dedupeKey, { owner, now, leaseMs: DELIVERY_LEASE_MS })) !==
      null;
  } catch (error) {
    journalCaught(error, "webhook.schedule.claim", null);
  }
  if (!claimed) {
    pending.delete(event.dedupeKey);
    return;
  }
  void Promise.resolve()
    .then(() => deps.onEvent!(event))
    .then(() => deps.store.markHandled(event.dedupeKey))
    .catch((error: unknown) => {
      journalCaught(error, "webhook.schedule.then", null);
    })
    .finally(async () => {
      pending.delete(event.dedupeKey);
      await deps.store.release(event.dedupeKey, owner).catch((error: unknown) => {
        journalCaught(error, "webhook.schedule.release", null);
      });
    });
}

function reject(reason: string): Response {
  const status = reason === "bad_payload" ? 400 : 401;
  return Response.json({ ok: false, reason }, { status });
}

function readTimestamp(rawBody: string): number | null {
  try {
    const parsed: unknown = JSON.parse(rawBody);
    return isRecord(parsed) ? readNumber(parsed, "webhookTimestamp") : null;
  } catch (caughtError1) {
    journalCaught(caughtError1, "webhook.readTimestamp.parse", null);
    return null;
  }
}

export function parseAgentEvent(
  rawBody: string,
  deliveryId: string,
  timestampMs: number,
): AcceptedLinearEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch (caughtError2) {
    journalCaught(caughtError2, "webhook.parseAgentEvent.parse", null);
    return null;
  }
  if (!isRecord(parsed)) return null;
  const type = readString(parsed, "type");
  if (type === "Comment") {
    const comment = webhookCommentEvent(parsed, rawBody, deliveryId);
    if (comment !== null) return comment;
  }
  const actionName = readString(parsed, "action");
  const session = isRecord(parsed["agentSession"]) ? parsed["agentSession"] : null;
  const activity = isRecord(parsed["agentActivity"]) ? parsed["agentActivity"] : null;
  const sessionId = session === null ? null : readString(session, "id");
  const issue = session !== null && isRecord(session["issue"]) ? session["issue"] : null;
  const issueId =
    session === null
      ? null
      : (readString(session, "issueId") ?? (issue === null ? null : readString(issue, "id")));
  const activityId = activity === null ? null : readString(activity, "id");
  const content = activity !== null && isRecord(activity["content"]) ? activity["content"] : null;
  const body =
    activity === null
      ? null
      : (readString(activity, "body") ?? (content === null ? null : readString(content, "body")));
  const closed =
    type === "AgentSessionEvent" &&
    session !== null &&
    (readString(session, "archivedAt") !== null ||
      readString(session, "dismissedAt") !== null ||
      readString(session, "status") === "stopping");
  const action = closed ? "prompted" : agentAction(type, actionName);
  const signal =
    closed || (action === "prompted" && isPawsStop(body))
      ? "stop"
      : activity === null
        ? null
        : readString(activity, "signal");
  const dedupeKey = dedupeFor(action, sessionId, activityId, deliveryId);
  return {
    dedupeKey,
    deliveryId,
    source: "webhook",
    action,
    sessionId,
    issueId,
    activityId,
    ...promptMetadata(rawBody),
    body,
    signal,
    updatedAtMs: timestampMs,
    payload: rawBody,
  };
}

function agentAction(type: string | null, action: string | null): LinearEventAction {
  if (type !== "AgentSessionEvent") return "other";
  if (action === "created") return "created";
  if (action === "prompted") return "prompted";
  return "other";
}

function dedupeFor(
  action: LinearEventAction,
  sessionId: string | null,
  activityId: string | null,
  deliveryId: string,
): string {
  if (action === "created" && sessionId !== null) return sessionCreatedKey(sessionId);
  if (action === "prompted" && activityId !== null) return activityKey(activityId);
  return deliveryKey(deliveryId);
}
