import type { SlackChatCutoff, SlackMessage } from "../db";
import { estimateContextTokens } from "../project-context";
import type { SlackChannelActor } from "./actor";

export type SlackChatSpeaker = `<@${string}>`;

export type SlackSnapshotRecord =
  | {
      kind: "question" | "pending";
      id: string;
      at: string;
      speaker: SlackChatSpeaker;
      text: string;
    }
  | { kind: "answer"; replyTo: string; at: string; speaker: "Paws"; text: string }
  | { kind: "fact"; origin: "system"; at: string; text: string };

export type SlackChatSnapshot = {
  requestId: string;
  audience: Omit<SlackChannelActor, "slackUserId">;
  speaker: SlackChatSpeaker;
  current: { id: string; at: string; speaker: SlackChatSpeaker; text: string };
  participants: SlackChatSpeaker[];
  records: SlackSnapshotRecord[];
  cutoff: SlackChatCutoff;
  messageIds: string[];
  sources: string[];
  omitted: { restricted: number; trimmed: number };
};

export const SLACK_CHAT_INPUT_TOKENS = 24_000;

const tsValue = (ts: string) => BigInt(ts.replace(".", ""));
const speakerOf = (slackUserId: string): SlackChatSpeaker => `<@${slackUserId}>`;
const atOf = (ts: string) => new Date(Number(ts.split(".")[0]) * 1000).toISOString();

type Placed = { row: SlackMessage; record: SlackSnapshotRecord; dependsOn: string | null };

export function buildSlackChatSnapshot(input: {
  actor: SlackChannelActor;
  current: SlackMessage;
  rows: readonly SlackMessage[];
  cutoff: SlackChatCutoff;
  allowedSources: ReadonlySet<string>;
  budgetTokens?: number;
}): SlackChatSnapshot {
  const { actor, current, cutoff, allowedSources } = input;
  const budget = input.budgetTokens ?? SLACK_CHAT_INPUT_TOKENS;
  const before = (ts: string | null): ts is string =>
    ts !== null && tsValue(ts) < tsValue(cutoff.ts);
  const allowed = (row: SlackMessage) => row.sources.every((source) => allowedSources.has(source));
  const delivered = (row: SlackMessage) => row.state === "confirmed" && row.invalidatedAt === null;
  let restricted = 0;

  const asked = new Map<string, SlackMessage>();
  for (const row of input.rows)
    if (
      row.kind === "question" &&
      row.id !== current.id &&
      row.deletedAt === null &&
      row.seq <= cutoff.seq &&
      before(row.ts) &&
      row.slackUserId
    )
      asked.set(row.id, row);
  const placed: Placed[] = [];
  const answered = new Set<string>();
  for (const row of input.rows) {
    if (row.kind === "question" || row.deletedAt !== null || row.seq > cutoff.seq) continue;
    if (!before(row.ts) || !delivered(row)) continue;
    if (row.kind === "answer" && !asked.has(row.replyTo ?? "")) continue;
    if (!allowed(row)) {
      restricted++;
      continue;
    }
    const at = atOf(row.ts);
    if (row.kind === "answer") {
      const question = asked.get(row.replyTo!)!;
      answered.add(question.id);
      const record = { kind: "answer", replyTo: question.ts!, at, speaker: "Paws", text: row.text };
      placed.push({ row, record: record as SlackSnapshotRecord, dependsOn: question.id });
    } else if (row.kind === "follow_up") {
      const record = { kind: "fact", origin: "system", at, text: row.text } as const;
      placed.push({ row, record, dependsOn: null });
    }
  }
  for (const row of asked.values()) {
    const kind = answered.has(row.id) || row.state !== "pending" ? "question" : "pending";
    const id = row.ts!;
    const speaker = speakerOf(row.slackUserId!);
    placed.push({
      row,
      record: { kind, id, at: atOf(id), speaker, text: row.text },
      dependsOn: null,
    });
  }
  placed.sort(
    (left, right) =>
      Number(tsValue(left.row.ts!) - tsValue(right.row.ts!)) || left.row.seq - right.row.seq,
  );

  const speaker = speakerOf(actor.slackUserId);
  const currentRecord = { id: current.ts!, at: atOf(current.ts!), speaker, text: current.text };
  const cost = (record: object) => estimateContextTokens(JSON.stringify(record)) + 1;
  let total = cost({ kind: "current", ...currentRecord });
  for (const entry of placed) total += cost(entry.record);
  const dropped = new Set<string>();
  for (const entry of placed) {
    if (total <= budget) break;
    if (dropped.has(entry.row.id)) continue;
    for (const other of placed)
      if (other === entry || (entry.row.kind === "question" && other.dependsOn === entry.row.id))
        if (!dropped.has(other.row.id)) {
          dropped.add(other.row.id);
          total -= cost(other.record);
        }
  }
  const kept = placed.filter((entry) => !dropped.has(entry.row.id));

  const sources = new Set<string>();
  for (const { row } of kept)
    if (row.kind !== "question") for (const s of row.sources) sources.add(s);
  const participants: SlackChatSpeaker[] = [];
  for (const record of [...kept.map((entry) => entry.record), currentRecord])
    if ("speaker" in record && record.speaker !== "Paws" && !participants.includes(record.speaker))
      participants.push(record.speaker);
  const { slackUserId: _sender, ...audience } = actor;
  return {
    requestId: current.requestId,
    audience,
    speaker,
    current: currentRecord,
    participants,
    records: kept.map((entry) => entry.record),
    cutoff,
    messageIds: [...kept.map((entry) => entry.row.id), current.id],
    sources: [...sources].toSorted(),
    omitted: { restricted, trimmed: dropped.size },
  };
}
