import {
  lockSlackStatusSteps,
  readSettingSteps,
  updateSettingSteps,
  type Q,
  type Steps,
} from "../db";

export type SlackChannelActor = {
  kind: "slack_channel";
  workspaceId: string;
  teamId: string;
  generation: number;
  channelId: string;
  slackUserId: string;
  policyRevision: number;
};

type Binding = { teamId: string; channelId: string; generation: number; revision?: number };
type Place = Omit<SlackChannelActor, "kind" | "policyRevision"> & { threadTs: string };

export const slackChannelKey = (workspaceId: string) => `slack.channel:${workspaceId}`;
const key = (
  kind: string,
  place: Pick<Place, "workspaceId" | "teamId" | "channelId">,
  ...rest: string[]
) => [`slack.chat-${kind}`, place.workspaceId, place.teamId, place.channelId, ...rest].join(":");

export const SLACK_CHAT_LIMITS = { windowMs: 10 * 60_000, sender: 10, channel: 60 };

const tsValue = (ts: string) => BigInt(ts.replace(".", ""));
const parsed = <T>(value: string | null) => (value === null ? null : (JSON.parse(value) as T));

export function* slackChannelActorSteps(
  q: Q,
  install: { workspaceId: string; generation: number } | null,
  place: Omit<Place, "threadTs">,
): Steps<SlackChannelActor | null> {
  if (install?.workspaceId !== place.workspaceId || install.generation !== place.generation)
    return null;
  const binding = parsed<Binding>(yield* readSettingSteps(q, slackChannelKey(place.workspaceId)));
  if (binding?.teamId !== place.teamId || binding.channelId !== place.channelId) return null;
  if (binding.generation !== place.generation) return null;
  const { workspaceId, teamId, channelId, slackUserId, generation } = place;
  const policyRevision = binding.revision ?? 0;
  return {
    kind: "slack_channel",
    workspaceId,
    teamId,
    generation,
    channelId,
    slackUserId,
    policyRevision,
  };
}

export function* acceptSlackChatThreadSteps(
  q: Q,
  actor: SlackChannelActor,
  threadTs: string,
  now: number,
) {
  const mark = JSON.stringify({ generation: actor.generation, revision: actor.policyRevision });
  yield* updateSettingSteps(q, key("thread", actor, threadTs), () => mark, now);
}

export function* slackChatThreadAcceptedSteps(q: Q, actor: SlackChannelActor, threadTs: string) {
  const stored = yield* readSettingSteps(q, key("thread", actor, threadTs));
  const mark = parsed<{ generation: number; revision: number }>(stored);
  return mark?.generation === actor.generation && mark.revision === actor.policyRevision;
}

export function* stopSlackChatSteps(q: Q, place: Place, ts: string, now: number): Steps<void> {
  const stop = key("stop", place, place.threadTs, place.slackUserId);
  const later = (stored: string | null) =>
    stored !== null && tsValue(stored) >= tsValue(ts) ? stored : ts;
  yield* updateSettingSteps(q, stop, later, now);
}

export function* slackChatStoppedSteps(q: Q, place: Place, ts: string): Steps<boolean> {
  const stopped = yield* readSettingSteps(q, key("stop", place, place.threadTs, place.slackUserId));
  return stopped !== null && tsValue(ts) <= tsValue(stopped);
}

export function* takeSlackChatSlotSteps(
  q: Q,
  actor: SlackChannelActor,
  now: number,
): Steps<boolean> {
  const { windowMs, sender, channel } = SLACK_CHAT_LIMITS;
  const rate = key("rate", actor);
  yield* lockSlackStatusSteps(q, rate);
  const stored = parsed<unknown>(yield* readSettingSteps(q, rate));
  const recent = (Array.isArray(stored) ? (stored as { u?: unknown; at?: unknown }[]) : []).filter(
    (ask) => typeof ask?.u === "string" && typeof ask.at === "number" && now - ask.at < windowMs,
  );
  const own = recent.filter((ask) => ask.u === actor.slackUserId).length;
  if (own >= sender || recent.length >= channel) return false;
  const next = [...recent, { u: actor.slackUserId, at: now }];
  yield* updateSettingSteps(q, rate, () => JSON.stringify(next), now);
  return true;
}
