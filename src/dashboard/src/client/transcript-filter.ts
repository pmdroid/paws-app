import type { ActivityKind } from "../contract";

export const transcriptGroups = {
  messages: "Agent messages",
  replies: "Human replies",
  paws: "Paws updates",
  tools: "Tool calls",
  results: "Tool results",
  changes: "Code changes",
  events: "System events",
  errors: "Errors",
} as const;

export type TranscriptGroup = keyof typeof transcriptGroups;

export const activityGroup: Record<ActivityKind, TranscriptGroup> = {
  thought: "messages",
  prompt: "replies",
  elicitation: "messages",
  action: "tools",
  tool: "tools",
  ok: "results",
  system: "events",
  err: "errors",
};

const groups = Object.keys(transcriptGroups) as TranscriptGroup[];
export const conversationFilters: readonly TranscriptGroup[] = ["messages", "replies", "paws"];
let selected: readonly TranscriptGroup[] = conversationFilters;

// Why: A long run can have thousands of entries. Only build older rows when requested.
let earlier: { run: string; count: number } | undefined;

export function earlierUpdates(run: string): number {
  return earlier?.run === run ? earlier.count : 0;
}

export function showEarlierUpdates(run: string): void {
  earlier = { run, count: earlierUpdates(run) + 50 };
}

export function transcriptFilters(): readonly TranscriptGroup[] {
  return selected;
}

export function setTranscriptFilters(next: readonly TranscriptGroup[]): void {
  earlier = undefined;
  selected = next.length ? next : ["messages"];
}

export function toggleTranscriptFilter(key: string): void {
  if (key === "all") return setTranscriptFilters(groups);
  if (key === "reset") return setTranscriptFilters(conversationFilters);
  if (key === "agent") return setTranscriptFilters(["messages"]);
  const group = groups.find((value) => value === key);
  if (!group) return;
  setTranscriptFilters(
    selected.includes(group) ? selected.filter((value) => value !== group) : [...selected, group],
  );
}
