import type { Means, StepState, WorkStatus, WorkStatusRound, WorkStatusStep } from "../contract";
import { esc } from "./format";
import type { StatusShape } from "./ui/design";

export const LANES = [
  ["needs", "Needs you"],
  ["active", "In progress"],
  ["waiting", "Waiting"],
  ["paused", "Paused"],
  ["backlog", "Backlog"],
  ["done", "Done"],
  ["cancelled", "Cancelled"],
] as const;
export type Lane = (typeof LANES)[number][0];
export type Tone = "ok" | "warn" | "bad" | "mute" | "accent";
type Meaning = Readonly<{ label: string; shape: StatusShape; tone: Tone; lane: Lane }>;

/* Invariant: The one place that says how a meaning is called, which color it has and where it goes. */
export const MEANING: Readonly<Record<Means, Meaning>> = {
  not_started: { label: "Not started", shape: "queued", tone: "mute", lane: "backlog" },
  waiting: { label: "Waiting", shape: "waiting", tone: "mute", lane: "waiting" },
  working: { label: "Working", shape: "running", tone: "accent", lane: "active" },
  person: { label: "Needs you", shape: "awaiting", tone: "warn", lane: "needs" },
  paused: { label: "Paused", shape: "paused", tone: "mute", lane: "paused" },
  failed: { label: "Failed", shape: "human", tone: "bad", lane: "needs" },
  done: { label: "Done", shape: "merged", tone: "ok", lane: "done" },
  cancelled: { label: "Cancelled", shape: "stopped", tone: "mute", lane: "cancelled" },
  unknown: { label: "No sign", shape: "unknown", tone: "warn", lane: "active" },
};
/* Invariant: A step of the merge job has no status of its own, so this says its meaning. */
export const MERGE_STEP: Readonly<Record<StepState, Means>> = {
  done: "done",
  run: "working",
  wait: "not_started",
};
export const laneOf = ({ means }: Pick<WorkStatus, "means">): Lane => MEANING[means].lane;
export const laneName = (lane: Lane) => LANES.find(([id]) => id === lane)![1];

type Line = Pick<WorkStatus, "line" | "step">;
export const statusLine = ({ line, step }: Line) => (step ? `${step.title} · ${line}` : line);

const WHO = {
  starter: (name: string | null) => name ?? "the person who started it",
  team: (name: string | null) => (name ? `the team ${name}` : "the team"),
  admin: () => "an admin",
  outside: () => "somebody outside of Paws",
} as const;
/* Invariant: What stands beside the line: its checks, whom it waits for, a merge that is behind it, and the steps that went silent. */
export function statusNotes({ who, means, outcome, silent, facts }: WorkStatus): string[] {
  const others = silent - (means === "unknown" ? 1 : 0);
  return [
    ...(facts.why === "checks" ? [`${facts.passed} of ${facts.total} checks passed`] : []),
    ...(who && who.kind !== "you" ? [`For ${WHO[who.kind](who.name)}`] : []),
    ...(outcome === "merged" && means !== "done" ? ["Merged"] : []),
    ...(others > 0 ? [`${others} ${others === 1 ? "step gives" : "steps give"} no sign`] : []),
  ];
}
export const statusText = (status: WorkStatus) =>
  [statusLine(status), ...statusNotes(status)].join(" · ");
export const statusSearch = (status: WorkStatus) =>
  [MEANING[status.means].label, laneName(laneOf(status)), statusText(status)].join(" ");

const MINUTE = 60_000;
const DAY = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const FULL = new Intl.DateTimeFormat("en-US", {
  ...({ dateStyle: "long", timeStyle: "long", timeZone: "UTC" } as const),
});
export const fullTime = (iso: string) => FULL.format(new Date(iso));

export function elapsed(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / MINUTE);
  if (minutes < 1) return "under 1 min";
  if (minutes < 60) return `${minutes} min`;
  const rest = minutes % 60;
  return `${Math.floor(minutes / 60)} h${rest ? ` ${rest} min` : ""}`;
}

function clockAt(iso: string, generatedAt: string): string {
  const at = new Date(iso);
  const day = at.toISOString().slice(0, 10);
  const time = `${at.toISOString().slice(11, 16)} UTC`;
  return day === generatedAt.slice(0, 10) ? time : `${DAY.format(at)}, ${time}`;
}

type Timed = Pick<WorkStatus, "means" | "since" | "until" | "lastSignalAt">;
const ENDED: readonly Means[] = ["done", "cancelled"];
/* Invariant: The start of what it does now, when it goes on, and how long it is silent. */
export function statusTimes(
  { means, since, until, lastSignalAt }: Timed,
  generatedAt: string,
): { at: string; text: string }[] {
  const now = Date.parse(generatedAt);
  if (ENDED.includes(means)) return since ? [{ at: since, text: clockAt(since, generatedAt) }] : [];
  const from = means === "unknown" ? lastSignalAt : since;
  return [
    ...(from
      ? [
          {
            at: from,
            text: `${means === "unknown" ? "last sign " : "for "}${elapsed(now - Date.parse(from))}${means === "unknown" ? " ago" : ""}`,
          },
        ]
      : []),
    ...(until ? [{ at: until, text: `until ${clockAt(until, generatedAt)}` }] : []),
  ];
}
export const statusTime = (status: Timed, generatedAt: string) =>
  statusTimes(status, generatedAt)
    .map(({ text }) => text)
    .join(" · ");
export const statusTimeHtml = (status: Timed, generatedAt: string) =>
  statusTimes(status, generatedAt)
    .map(
      ({ at, text }) =>
        `<time datetime="${esc(at)}" title="${esc(fullTime(at))}">${esc(text)}</time>`,
    )
    .join(" · ");

export function stepNotes({ means, again, tries, optional }: WorkStatusStep): string[] {
  return [
    ...(again ? ["again after the fix"] : []),
    ...(tries ? [`try ${tries.round}${tries.most === null ? "" : ` of ${tries.most}`}`] : []),
    ...(optional && means === "failed" ? ["the work goes on without it"] : []),
  ];
}

const CAUSES: Record<WorkStatusRound["cause"], string> = {
  findings: "Closeout findings",
  ci: "CI",
  review: "Review on the pull request",
  conflict: "Merge conflict",
  suggested: "Suggested change",
  follow_up: "Follow-up",
};
const ENDS: Record<NonNullable<WorkStatusRound["outcome"]>, string> = {
  fixed: "fixed",
  not_fixed: "not fixed",
  asked: "asked a person",
  abandoned: "given up",
};
export const causeWords = (cause: WorkStatusRound["cause"]): string => CAUSES[cause];
export const roundWords = ({ cause, round, most, outcome }: WorkStatusRound) => ({
  number: most === null ? String(round) : `${round} of ${most}`,
  cause: CAUSES[cause],
  result: outcome === null ? "running" : ENDS[outcome],
});
