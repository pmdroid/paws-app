import { journalCaught } from "../journal";
import { createBodyReader } from "../webhook-body";
import { createHmac, timingSafeEqual } from "node:crypto";

const readBody = createBodyReader({ slots: 16 });

export type SlackRevocation = {
  teamId: string;
  appId: string | null;
  /** Bot user ids whose tokens Slack revoked; null when the whole app was uninstalled. */
  botUserIds: string[] | null;
  /** When Slack says the event happened; a token saved after it belongs to a newer install. */
  eventTimeMs: number;
};

export type SlackMention = {
  teamId: string;
  appId: string | null;
  eventId: string;
  channelId: string;
  slackUserId: string;
  text: string;
  ts: string;
  threadTs: string;
  externallyShared: boolean;
  direct?: boolean;
  mentioned?: false;
};

export type SlackSessionStop = {
  teamId: string;
  appId: string | null;
  eventId: string;
  channelId: string;
  slackUserId: string;
  threadTs: string;
  eventTs: string;
};

export type SlackMessageChange = {
  teamId: string;
  appId: string | null;
  eventId: string;
  channelId: string;
  threadTs: string;
  ts: string;
  change:
    | { kind: "edited"; slackUserId: string; text: string; editedTs: string }
    | { kind: "deleted" };
};

export type SlackInteraction = {
  teamId: string;
  appId: string;
  slackUserId: string;
  channelId: string;
  threadTs: string;
  messageTs: string;
  actionId: string;
  value: string;
  actionTs: string;
};

export async function handleSlackWebhook(
  request: Request,
  secret: string | null,
  now = Date.now(),
  onRevoked?: (revocation: SlackRevocation) => Promise<unknown>,
  onMention?: (mention: SlackMention) => Promise<unknown>,
  onInteraction?: (interaction: SlackInteraction) => Promise<unknown>,
  onSessionStopped?: (stop: SlackSessionStop) => Promise<unknown>,
  onMessageChanged?: (change: SlackMessageChange) => Promise<unknown>,
): Promise<Response> {
  if (request.method !== "POST") return new Response("Method not allowed.", { status: 405 });
  const signature = request.headers.get("x-slack-signature");
  const timestamp = request.headers.get("x-slack-request-timestamp");
  if (
    !secret ||
    !signature ||
    !/^v0=[a-f0-9]{64}$/.test(signature) ||
    !timestamp ||
    !/^\d+$/.test(timestamp) ||
    Math.abs(now / 1000 - Number(timestamp)) > 300
  )
    return new Response("Unauthorized.", { status: 401 });
  const raw = await readBody(request, 1024 * 1024);
  if (raw instanceof Response) return raw;
  const expected = `v0=${createHmac("sha256", secret).update(`v0:${timestamp}:`).update(raw).digest("hex")}`;
  if (!timingSafeEqual(Buffer.from(signature), Buffer.from(expected)))
    return new Response("Unauthorized.", { status: 401 });
  const form = /^application\/x-www-form-urlencoded\b/i.test(
    request.headers.get("content-type") ?? "",
  );
  let payload: unknown;
  try {
    const text = raw.toString("utf8");
    payload = JSON.parse(form ? (new URLSearchParams(text).get("payload") ?? "") : text);
  } catch (caughtError1) {
    journalCaught(caughtError1, "webhook.handleSlackWebhook.parse", null);
    return new Response("Invalid Slack payload.", { status: 400 });
  }
  if (form) {
    const interaction = onInteraction && slackInteraction(payload);
    if (interaction === undefined)
      return new Response("Unsupported Slack interaction.", { status: 400 });
    if (interaction) await onInteraction!(interaction);
    return new Response(null, { status: 200 });
  }
  if (
    typeof payload === "object" &&
    payload !== null &&
    "type" in payload &&
    payload.type === "url_verification" &&
    "challenge" in payload &&
    typeof payload.challenge === "string"
  )
    return Response.json({ challenge: payload.challenge });
  const revocation = onRevoked && slackRevocation(payload);
  if (revocation !== undefined) {
    if (revocation) await onRevoked!(revocation);
    return new Response("ok", { status: 200 });
  }
  const change = slackMessageChange(payload);
  if (change !== undefined) {
    if (change && onMessageChanged) await onMessageChanged(change);
    return new Response("ok", { status: 200 });
  }
  const mention = onMention && slackMention(payload);
  if (mention !== undefined) {
    if (mention) await onMention!(mention);
    return new Response("ok", { status: 200 });
  }
  const stop = onSessionStopped && slackSessionStop(payload);
  if (stop !== undefined) {
    if (stop) await onSessionStopped!(stop);
    return new Response("ok", { status: 200 });
  }
  return new Response("Unsupported Slack event.", { status: 400 });
}

function slackRevocation(payload: unknown): SlackRevocation | null | undefined {
  if (!isRecord(payload) || payload.type !== "event_callback" || !isRecord(payload.event)) return;
  const teamId = payload.team_id;
  if (typeof teamId !== "string" || teamId === "") return;
  const appId = typeof payload.api_app_id === "string" ? payload.api_app_id : null;
  const time = payload.event_time;
  if (typeof time !== "number" || !Number.isFinite(time) || time <= 0) return;
  const eventTimeMs = time * 1000;
  const event = payload.event;
  if (event.type === "app_uninstalled") return { teamId, appId, botUserIds: null, eventTimeMs };
  if (event.type !== "tokens_revoked" || !isRecord(event.tokens)) return;
  const bot = event.tokens.bot ?? [];
  if (!Array.isArray(bot)) return;
  const botUserIds = bot.filter((id): id is string => typeof id === "string");
  return botUserIds.length > 0 ? { teamId, appId, botUserIds, eventTimeMs } : null;
}

const ID = /^[A-Z0-9]{2,32}$/;
const TS = /^\d{9,12}\.\d{6}$/;

function slackMention(payload: unknown): SlackMention | null | undefined {
  if (!isRecord(payload) || payload.type !== "event_callback" || !isRecord(payload.event)) return;
  const event = payload.event as Record<string, string | undefined>;
  const direct = event.channel_type === "im" || /^D/.test(event.channel ?? "");
  if (event.type !== "app_mention" && event.type !== "message") return;
  const reply = event.type === "message" && !direct;
  const { team_id: teamId, event_id: eventId, api_app_id: appId } = payload;
  const { channel, user, text, ts, thread_ts: threadTs = ts } = event;
  if (reply && threadTs === ts) return null;
  const ids = [teamId, channel, user];
  if (event.subtype !== undefined || event.bot_id !== undefined || typeof text !== "string")
    return null;
  if (!ids.every((id) => typeof id === "string" && ID.test(id))) return null;
  if (!TS.test(ts ?? "") || !TS.test(threadTs ?? "")) return null;
  if (typeof eventId !== "string" || !/^Ev[A-Z0-9]{4,40}$/.test(eventId)) return null;
  return {
    teamId: teamId as string,
    appId: typeof appId === "string" ? appId : null,
    eventId,
    channelId: channel!,
    slackUserId: user!,
    text: text.slice(0, 8000),
    ts: ts!,
    threadTs: threadTs!,
    externallyShared: direct ? false : payload.is_ext_shared_channel !== false,
    ...(direct ? { direct } : {}),
    ...(reply ? { mentioned: false as const } : {}),
  };
}

function slackMessageChange(payload: unknown): SlackMessageChange | null | undefined {
  if (!isRecord(payload) || payload.type !== "event_callback" || !isRecord(payload.event)) return;
  const event = payload.event;
  if (event.type !== "message") return;
  if (event.subtype !== "message_changed" && event.subtype !== "message_deleted") return;
  const { team_id: teamId, event_id: eventId, api_app_id: appId } = payload;
  const channel = event.channel;
  if (![teamId, channel].every((id) => typeof id === "string" && ID.test(id))) return null;
  if (typeof eventId !== "string" || !/^Ev[A-Z0-9]{4,40}$/.test(eventId)) return null;
  const head = {
    teamId: teamId as string,
    appId: typeof appId === "string" ? appId : null,
    eventId,
    channelId: channel as string,
  };
  const previous = isRecord(event.previous_message) ? event.previous_message : {};
  const ts = (value: unknown) => (typeof value === "string" && TS.test(value) ? value : null);
  if (event.subtype === "message_deleted") {
    const deleted = ts(event.deleted_ts);
    const threadTs = ts(previous.thread_ts) ?? deleted;
    if (!deleted || !threadTs) return null;
    return { ...head, threadTs, ts: deleted, change: { kind: "deleted" } };
  }
  const message = isRecord(event.message) ? event.message : null;
  const edited = message && isRecord(message.edited) ? message.edited : null;
  const at = ts(message?.ts);
  const threadTs = ts(message?.thread_ts) ?? at;
  const editedTs = ts(edited?.ts);
  const user = message?.user;
  if (!message || !at || !threadTs || !editedTs || typeof message.text !== "string") return null;
  if (message.bot_id !== undefined || typeof user !== "string" || !ID.test(user)) return null;
  const text = message.text.slice(0, 8000);
  return {
    ...head,
    threadTs,
    ts: at,
    change: { kind: "edited", slackUserId: user, text, editedTs },
  };
}

function slackSessionStop(payload: unknown): SlackSessionStop | null | undefined {
  if (!isRecord(payload) || payload.type !== "event_callback" || !isRecord(payload.event)) return;
  const event = payload.event;
  if (event.type !== "agent_session_stopped") return;
  const { team_id: teamId, event_id: eventId, api_app_id: appId } = payload;
  const { channel, user, thread_ts: threadTs, event_ts: eventTs } = event;
  if (![teamId, channel, user].every((id) => typeof id === "string" && ID.test(id))) return null;
  if (![threadTs, eventTs].every((ts) => typeof ts === "string" && TS.test(ts))) return null;
  if (typeof eventId !== "string" || !/^Ev[A-Z0-9]{4,40}$/.test(eventId)) return null;
  return {
    teamId: teamId as string,
    appId: typeof appId === "string" ? appId : null,
    eventId,
    channelId: channel as string,
    slackUserId: user as string,
    threadTs: threadTs as string,
    eventTs: eventTs as string,
  };
}

function slackInteraction(payload: unknown): SlackInteraction | null | undefined {
  if (!isRecord(payload) || payload.type !== "block_actions") return;
  const field = (record: unknown, name: string) =>
    isRecord(record) && typeof record[name] === "string" ? (record[name] as string) : undefined;
  const action = Array.isArray(payload.actions) ? payload.actions[0] : undefined;
  const messageTs = field(payload.message, "ts") ?? field(payload.container, "message_ts");
  const interaction = {
    teamId: field(payload.team, "id"),
    appId: field(payload, "api_app_id"),
    slackUserId: field(payload.user, "id"),
    channelId: field(payload.channel, "id") ?? field(payload.container, "channel_id"),
    threadTs: field(payload.message, "thread_ts") ?? messageTs,
    messageTs,
    actionId: field(action, "action_id"),
    value: field(action, "value") ?? "",
    actionTs: field(action, "action_ts"),
  };
  const { teamId, appId, slackUserId, channelId, threadTs, actionId, actionTs, value } =
    interaction;
  if (![teamId, appId, slackUserId, channelId].every((id) => id !== undefined && ID.test(id)))
    return null;
  if (![threadTs, messageTs, actionTs].every((ts) => ts !== undefined && TS.test(ts))) return null;
  if (!actionId || !/^[\w.:-]{1,255}$/.test(actionId) || value.length > 2000) return null;
  return interaction as SlackInteraction;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
