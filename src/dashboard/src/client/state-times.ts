import type { Where } from "../../../core";
import type {
  IssueListItem,
  StatusItem,
  StatusMergedTimes,
  StatusStateTime,
  StatusStateTimes,
} from "../contract";
import { esc } from "./format";

const MINUTE = 60_000;

/* Invariant: The name of each place in a history, in the order that a person reads them. What the work does now is its status. */
const NAMES: Readonly<Record<Where, string>> = {
  start: "planning",
  slot: "queued",
  agent: "running",
  closeout: "verifying",
  interrupted: "recovering",
  answer: "awaiting input",
  resume: "paused",
  delivery: "merge queue",
  retry: "failed",
  nowhere: "without a workflow",
  merged: "merged",
  finished: "completed",
  cancelled: "cancelled",
};
const ORDER = Object.keys(NAMES);

const WAITING: readonly Where[] = ["slot", "interrupted", "answer", "resume", "delivery", "retry"];

export const stateName = (state: Where): string => NAMES[state];
export function stateTitle(state: Where): string {
  const name = stateName(state);
  return name.charAt(0).toUpperCase() + name.slice(1);
}

export function minutesLabel(ms: number): string {
  return `${Math.round(ms / MINUTE)} min`;
}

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

export function compactAge(ms: number): string {
  return compactDuration(ms) || "—";
}

export function compactDuration(duration: number): string {
  if (!Number.isFinite(duration)) return "";
  const { hours, rest } = durationParts(Math.max(0, duration));
  if (hours >= 24) return `${Math.floor(hours / 24)}d`;
  if (!hours) return `${rest}m`;
  return rest ? `${hours}h ${rest}m` : `${hours}h`;
}

function ordered(states: readonly StatusStateTime[]): StatusStateTime[] {
  const rank = (state: Where) => ORDER.indexOf(state);
  return states
    .filter((entry) => entry.ms > 0)
    .sort((left, right) => rank(left.state) - rank(right.state));
}

function age(times: StatusStateTimes): number {
  return Date.parse(times.until) - Date.parse(times.since);
}

export function biggestWait(times: StatusStateTimes): StatusStateTime | null {
  let biggest: StatusStateTime | null = null;
  for (const entry of times.states)
    if (WAITING.includes(entry.state) && entry.ms >= MINUTE && entry.ms > (biggest?.ms ?? 0))
      biggest = entry;
  return biggest;
}

export function itemAgeLine(item: Pick<StatusItem, "stateTimes">): string | null {
  const times = item.stateTimes;
  if (!times || times.current === null) return null;
  const wait = biggestWait(times);
  return [
    hoursLabel(age(times)),
    ...(wait ? [`${hoursLabel(wait.ms)} ${stateName(wait.state)}`] : []),
  ].join(" · ");
}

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

const MERGED_TONES: Readonly<Partial<Record<Where, string>>> = {
  agent: "accent",
  closeout: "g8",
  answer: "wait",
  delivery: "ok",
};

export function mergedTimesSection(times: StatusMergedTimes | undefined): string {
  if (!times) return "";
  const figures = [
    ["merged", times.merged],
    ["median, start to merge", hoursLabel(times.medianMs)],
    ["p90, start to merge", hoursLabel(times.p90Ms)],
  ];
  const states = times.states.filter(({ ms }) => ms > 0).sort((a, b) => b.ms - a.ms);
  const durations = states.map(({ ms, state }) => ({
    ms,
    label: stateTitle(state),
    tone: MERGED_TONES[state] ?? "g5",
  }));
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
