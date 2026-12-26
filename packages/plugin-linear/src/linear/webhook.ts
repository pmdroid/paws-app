import { journalCaught } from "../../../../src/plugins/bundled-host";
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
import { isPawsStop } from "./event-dispatch";
import { isRecord, readNumber, readString } from "./read";

export const TIMESTAMP_WINDOW_MS = 60_000;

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

export const WEBHOOK_CURSOR = "linear:webhook";

export const WEBHOOK_SESSION_CURSOR = "linear:webhook-session";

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

export function verifyLinearDelivery(input: {
  signature: string | null;
  secret: string | null;
  rawBody: Uint8Array;
  now: number;
}): SignatureCheck {
  const signed = checkLinearHmac(input);
  if (!signed.ok) return signed;
  return checkLinearTimestamp(
    readTimestamp(Buffer.from(input.rawBody).toString("utf8")),
    input.now,
  );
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
