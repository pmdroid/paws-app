import type {
  IssueListItem,
  StatusItem,
  StatusMergedTimes,
  StatusStateTime,
  StatusStateTimes,
} from "../contract";
import { esc } from "./format";

const MINUTE = 60_000;

/** Engine states in the order the issue duration bar lists them. */
const STATE_ORDER = [
  "planning",
  "queued",
  "running",
  "verifying",
  "recovering",
  "awaiting_input",
  "paused",
  "merge_queue",
  "failed",
  "manual",
] as const;

const STATE_NAMES: Record<string, string> = {
  awaiting_input: "awaiting input",
  merge_queue: "merge queue",
};

/** States where nobody is working on the item: it waits for a slot, a person, a crash or a merge. */
const WAITING_STATES = new Set([
  "queued",
  "recovering",
  "awaiting_input",
  "paused",
  "merge_queue",
  "failed",
  "manual",
]);

export function stateName(state: string): string {
  return STATE_NAMES[state] ?? state.replace(/_/g, " ");
}

/** Whole minutes, such as "187 min". */
export function minutesLabel(ms: number): string {
  return `${Math.round(ms / MINUTE)} min`;
}

/** Hours and minutes, such as "3 h 10 min", "2 h" or "45 min". */
export function hoursLabel(ms: number): string {
  const { hours, rest } = durationParts(ms);
  if (hours === 0) return `${rest} min`;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

function durationParts(ms: number) {
  const minutes = Math.round(ms / MINUTE);
  return { hours: Math.floor(minutes / 60), rest: minutes % 60 };
}

export function compactIssueAge(item: IssueListItem, now: number): string {
  const duration = item.finishedAt
    ? now - Date.parse(item.finishedAt)
    : item.doing?.kind === "running" && item.activeMs !== undefined
      ? item.activeMs
      : item.stateTimes
        ? age(item.stateTimes)
        : item.doing?.since
          ? now - Date.parse(item.doing.since)
          : NaN;
  return compactAge(duration);
}

/** The age column's "3d", "2h 10m" or "14m". */
export function compactAge(ms: number): string {
  return compactDuration(ms) || "—";
}

/** The largest units that matter, such as "14m", "1h 35m" or "3d"; empty when unknown. */
export function compactDuration(duration: number): string {
  if (!Number.isFinite(duration)) return "";
  const { hours, rest } = durationParts(Math.max(0, duration));
  if (hours >= 24) return `${Math.floor(hours / 24)}d`;
  if (!hours) return `${rest}m`;
  return rest ? `${hours}h ${rest}m` : `${hours}h`;
}

function ordered(states: readonly StatusStateTime[]): StatusStateTime[] {
  const rank = (state: string) => {
    const at = (STATE_ORDER as readonly string[]).indexOf(state);
    return at === -1 ? STATE_ORDER.length : at;
  };
  return states
    .filter((entry) => entry.ms > 0)
    .sort((left, right) => rank(left.state) - rank(right.state));
}

function age(times: StatusStateTimes): number {
  return Date.parse(times.until) - Date.parse(times.since);
}

/** The waiting state the item spent longest in, while that is at least a minute. */
export function biggestWait(times: StatusStateTimes): StatusStateTime | null {
  let biggest: StatusStateTime | null = null;
  for (const entry of times.states)
    if (WAITING_STATES.has(entry.state) && entry.ms >= MINUTE && entry.ms > (biggest?.ms ?? 0))
      biggest = entry;
  return biggest;
}

/** An open item's age and its biggest waiting state, such as "3 h 10 min · 2 h recovering". */
export function itemAgeLine(item: Pick<StatusItem, "stateTimes">): string | null {
  const times = item.stateTimes;
  if (!times || times.current === null) return null;
  const wait = biggestWait(times);
  return [
    hoursLabel(age(times)),
    ...(wait ? [`${hoursLabel(wait.ms)} ${stateName(wait.state)}`] : []),
  ].join(" · ");
}

/**
 * The issue page's time bar: one segment per state the item spent time in, sized by that time
 * and labelled with its minutes, then the same as a list. The current state counts up to now.
 */
export function stateTimeBar(times: StatusStateTimes | undefined): string {
  const states = times ? ordered(times.states) : [];
  if (!times || states.length === 0) return "";
  const total = age(times);
  const label = (entry: StatusStateTime) =>
    `${stateName(entry.state)} ${minutesLabel(entry.ms)}${entry.state === times.current ? ", now" : ""}`;
  return `<section class="state-times" aria-labelledby="state-times-heading">
    <div class="between"><h2 id="state-times-heading">Time in each state</h2><span class="muted">${esc(times.current === null ? `${hoursLabel(total)} in all` : `${hoursLabel(total)} since delegation`)}</span></div>
    <div class="time-bar" aria-hidden="true">${states
      .map(
        (entry) =>
          `<span class="time-seg" data-state="${esc(entry.state)}" data-ms="${entry.ms}"${entry.state === times.current ? " data-current" : ""} title="${esc(label(entry))}"><span class="time-seg-label">${esc(minutesLabel(entry.ms))}</span></span>`,
      )
      .join("")}</div>
    <ul class="time-legend" role="list">${states
      .map(
        (entry) =>
          `<li data-state="${esc(entry.state)}"><i class="time-swatch" data-state="${esc(entry.state)}"></i>${esc(stateName(entry.state))} <b>${esc(minutesLabel(entry.ms))}</b>${entry.state === times.current ? ' <span class="muted">now</span>' : ""}</li>`,
      )
      .join("")}</ul>
  </section>`;
}

const MERGED_STATE_STYLES: Readonly<Record<string, readonly [string, string]>> = {
  queued: ["Queued", "g5"],
  running: ["Working", "accent"],
  verifying: ["Closeout", "g8"],
  awaiting_input: ["Awaiting input", "wait"],
  merge_queue: ["Merge queue", "ok"],
};

export function mergedTimesSection(times: StatusMergedTimes | undefined): string {
  if (!times) return "";
  const figures = [
    ["merged", times.merged],
    ["median, start to merge", hoursLabel(times.medianMs)],
    ["p90, start to merge", hoursLabel(times.p90Ms)],
  ];
  const states = times.states.filter(({ ms }) => ms > 0).sort((a, b) => b.ms - a.ms);
  const durations = states.map(({ ms, state }) => {
    const [label, tone] = Object.hasOwn(MERGED_STATE_STYLES, state)
      ? MERGED_STATE_STYLES[state]!
      : [state.replace(/_/g, " "), "g5"];
    return { ms, label: label.charAt(0).toUpperCase() + label.slice(1), tone };
  });
  return `<section class="merged-times" aria-labelledby="merged-times-heading">
    <h2 id="merged-times-heading">Last 24 hours</h2>
    <dl class="merged-stats">${figures.map(([label, value]) => `<div><dt>${label}</dt><dd>${value}</dd></div>`).join("")}</dl>
    ${
      durations.length
        ? `<div class="merged-duration-bar" aria-hidden="true">${durations.map(({ tone, ms }) => `<span class="merged-duration-segment" data-tone="${tone}" data-ms="${ms}"></span>`).join("")}</div>
    <ul class="merged-duration-legend" aria-label="Average time per merged item" role="list">${durations.map(({ tone, label, ms }) => `<li><i data-tone="${tone}" aria-hidden="true"></i><span>${esc(label)} <b>${minutesLabel(ms)}</b></span></li>`).join("")}</ul>`
        : ""
    }
  </section>`;
}
