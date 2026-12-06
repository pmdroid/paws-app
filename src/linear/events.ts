import { journalCaught } from "../journal";
import { isRecord, readNumber, readString } from "./read";

export type LinearEventAction = "created" | "prompted" | "other";

export type LinearEventSource = "webhook" | "poll";

/** One Linear agent-session event after it has been verified or polled. */
export type AcceptedLinearEvent = {
  dedupeKey: string;
  deliveryId: string | null;
  source: LinearEventSource;
  action: LinearEventAction;
  sessionId: string | null;
  issueId: string | null;
  activityId: string | null;
  actorId?: string | null;
  activityCreatedAtMs?: number | null;
  body: string | null;
  signal: string | null;
  signalMetadata?: unknown;
  updatedAtMs: number;
  payload: string;
};

export function sessionCreatedKey(sessionId: string): string {
  return `session:${sessionId}:created`;
}

export function activityKey(activityId: string): string {
  return `activity:${activityId}`;
}

export function deliveryKey(deliveryId: string): string {
  return `delivery:${deliveryId}`;
}

export function readPromptAuthorId(activity: Record<string, unknown>): string | null {
  const author = activity["promptAuthor"];
  const user = activity["user"];
  return (
    readString(activity, "promptAuthorId") ??
    (isRecord(author) ? readString(author, "id") : null) ??
    readString(activity, "userId") ??
    (isRecord(user) ? readString(user, "id") : null)
  );
}

export function promptMetadata(
  payload: string,
): Pick<AcceptedLinearEvent, "actorId" | "activityCreatedAtMs" | "signalMetadata"> {
  const empty = {};
  try {
    const parsed: unknown = JSON.parse(payload);
    if (!isRecord(parsed)) return empty;
    const activity = isRecord(parsed["agentActivity"]) ? parsed["agentActivity"] : null;
    const signalMetadata = (activity ?? parsed)["signalMetadata"];
    const signalFields = signalMetadata == null ? {} : { signalMetadata };
    if (activity === null) {
      return {
        ...signalFields,
        actorId: readString(parsed, "actorId"),
        ...(parsed["activityCreatedAtMs"] === undefined
          ? {}
          : { activityCreatedAtMs: readNumber(parsed, "activityCreatedAtMs") }),
      };
    }
    const createdAt = readString(activity, "createdAt");
    const parsedTime = createdAt === null ? NaN : Date.parse(createdAt);
    return {
      ...signalFields,
      actorId: readPromptAuthorId(activity),
      activityCreatedAtMs: Number.isFinite(parsedTime) ? parsedTime : null,
    };
  } catch (caughtError1) {
    journalCaught(caughtError1, "events.promptMetadata.parse", null);
    return empty;
  }
}
