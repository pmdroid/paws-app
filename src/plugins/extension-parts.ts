import type { HostCheck, JsonValue } from "./api";
import type { HelperPart } from "./helper";
import type { StartPart } from "./start";
import type { DataPart } from "./store";
import type { WorkflowsPart } from "./workflow-parts";

/* Invariant: What every part of an extension gets, besides the needs that it declares. */
export type ExtensionHost = Readonly<{
  settings(): Promise<Readonly<Record<string, JsonValue>>>;
  secret(slot: string): Promise<string | null>;
  signal: AbortSignal;
  now(): number;
}>;

export type NewIssue = Readonly<{ key: string; itemId: string; title: string; body: string }>;
/* Invariant: `uncertain` means that the tracker's answer got lost. Paws tries nothing again on its own. */
export type IssueAnswer = Readonly<
  | { kind: "created" | "exists"; key: string; url: string }
  | {
      kind: "refused";
      why: "no_tracker" | "unsupported" | "daily_limit" | "unavailable" | "conflict";
      reason: string;
    }
  | { kind: "uncertain"; reason: string }
>;
export interface IssuesPart {
  /* Why: `key` is the plugin's own name for the request. The same key and text give the same issue. */
  create(issue: NewIssue): Promise<IssueAnswer>;
}

export type Signal = Readonly<{
  repository: string;
  /* Invariant: Names the failure, so the same one never opens a second item while the first is open. */
  key: string;
  title: string;
  /* Security: Text from outside. The agent gets it as quoted data. */
  text: string;
  /* Security: Only https addresses reach the work item. */
  links?: readonly Readonly<{ label: string; url: string }>[];
}>;
/* Why: `repeat` has an open item or came within the hour, `cooldown` had one that closed within a day, and `cap` is the daily limit. */
export type SignalAnswer = "started" | "proposed" | "repeat" | "cooldown" | "cap" | "refused";
export interface SignalsPart {
  /* Security: Paws alone decides what becomes of a report, with the settings `start`, `start_as` and `max_per_day` that an admin saved. */
  report(signal: Signal): Promise<SignalAnswer>;
}

export interface WorkParts {
  data: DataPart;
  issues: IssuesPart;
  helper: HelperPart;
  start: StartPart;
  signals: SignalsPart;
  workflows: WorkflowsPart;
}

export type EventMeta = Readonly<{ id: string; at: number; attempt: number }>;

export type BranchCheck = Readonly<
  Pick<HostCheck, "name" | "state" | "cancelled" | "url" | "completedAt">
>;
export type ReviewNote = Readonly<{
  key: string;
  review: string;
  severity: "P0" | "P1" | "P2" | "P3";
  location: string;
  explanation: string;
  reason: "pre-existing" | "below failOn";
}>;

export interface ExtensionEvents {
  /* Why: The checks on the default branch's newest commit, sent on each update. */
  "branch.checked": Readonly<{
    repository: string;
    branch: string;
    head: string;
    checks: readonly BranchCheck[];
  }>;
  /* Invariant: An accepted review with the findings that didn't stop it. With `truncated`, some were left out, so a finding that is missing here may still exist. */
  "review.completed": Readonly<{
    itemId: string;
    repository: string;
    head: string;
    findings: readonly ReviewNote[];
    truncated?: true;
  }>;
}
export type ExtensionEventName = keyof ExtensionEvents;

/* Why: Returning nothing is done, and throwing tries again later. */
export type Handled = void | Readonly<{ again: false; reason: string }>;

export type ToolCall = Readonly<{
  /* Invariant: The same call with the same content has the same key. */
  key: string;
  itemId: string;
  repository: string;
  args: Readonly<Record<string, JsonValue>>;
}>;
export type ToolAnswer = string | Readonly<{ text: string; isError?: boolean }>;

/* Why: The text of SKILL.md, or every file of the skill by its path. */
export type SkillFiles = string | Readonly<Record<string, string>>;
