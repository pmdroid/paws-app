import type { StatusCurrentPhase } from "../contract";
import { esc } from "./format";

const MINUTE = 60_000;
const QUIET_MS = 30 * MINUTE;

const DAY = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const FULL = new Intl.DateTimeFormat("en-US", {
  dateStyle: "long",
  timeStyle: "long",
  timeZone: "UTC",
});

export function phaseElapsed(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / MINUTE);
  if (minutes < 1) return "under 1 min";
  if (minutes < 60) return `${minutes} min`;
  const rest = minutes % 60;
  return `${Math.floor(minutes / 60)} h${rest ? ` ${rest} min` : ""}`;
}

export function phaseClock(iso: string, generatedAt: string): string {
  const at = new Date(iso);
  const time = `${at.toISOString().slice(11, 16)} UTC`;
  const today = new Date(generatedAt);
  const earlier =
    !Number.isNaN(today.getTime()) &&
    at.toISOString().slice(0, 10) < today.toISOString().slice(0, 10);
  return earlier ? `${DAY.format(at)}, ${time}` : time;
}

export function phaseFullTime(iso: string): string {
  return FULL.format(new Date(iso));
}

export interface PhaseTiming {
  start: string;
  elapsed: string | null;
  lastUpdate: string | null;
}

export function phaseTiming(phase: StatusCurrentPhase, generatedAt: string): PhaseTiming {
  const now = Date.parse(generatedAt);
  const inactive = phase.kind === "inactive";
  const since = phase.since === null ? NaN : Date.parse(phase.since);
  const signal = phase.lastSignalAt === null ? NaN : Date.parse(phase.lastSignalAt);
  const quiet = now - signal;
  return {
    start:
      phase.since === null
        ? "start time unknown"
        : `${inactive ? "at" : "since"} ${phaseClock(phase.since, generatedAt)}`,
    elapsed: inactive || Number.isNaN(since) ? null : phaseElapsed(now - since),
    lastUpdate:
      !Number.isNaN(quiet) && (phase.kind === "unknown" || quiet > QUIET_MS)
        ? `last update ${phaseElapsed(quiet)} ago`
        : null,
  };
}

export function phaseLine(phase: StatusCurrentPhase, generatedAt: string): string {
  const { start, elapsed, lastUpdate } = phaseTiming(phase, generatedAt);
  const time = elapsed ? `${start} (${elapsed})` : start;
  return `${phase.text} ${time}${lastUpdate ? ` · ${lastUpdate}` : ""}`;
}

function timeTag(iso: string, label: string): string {
  return `<time datetime="${esc(iso)}" title="${esc(phaseFullTime(iso))}">${esc(label)}</time>`;
}

export function phaseTimeHtml(
  phase: StatusCurrentPhase,
  generatedAt: string,
  layout: "line" | "row",
): string {
  const { start, elapsed, lastUpdate } = phaseTiming(phase, generatedAt);
  const startHtml = phase.since === null ? esc(start) : timeTag(phase.since, start);
  const parts = [
    elapsed
      ? layout === "row"
        ? `${startHtml} · ${esc(elapsed)}`
        : `${startHtml} (${esc(elapsed)})`
      : startHtml,
    lastUpdate && phase.lastSignalAt ? timeTag(phase.lastSignalAt, lastUpdate) : "",
  ];
  return parts.filter(Boolean).join(" · ");
}

export function issuePhaseTimeHtml(phase: StatusCurrentPhase, generatedAt: string): string {
  if (phase.kind === "attention" || phase.kind === "inactive") return "";
  const { start, elapsed, lastUpdate } = phaseTiming(phase, generatedAt);
  const update = lastUpdate && phase.lastSignalAt ? timeTag(phase.lastSignalAt, lastUpdate) : "";
  if (phase.since === null) return update || esc(start);
  const more = [elapsed && esc(elapsed), phase.lastSignalAt === phase.since ? "" : update];
  return `${timeTag(phase.since, start)}<span class="phase-more"> · ${more.filter(Boolean).join(" · ")}</span>`;
}

export function phaseActivityHtml(phase: StatusCurrentPhase, generatedAt: string): string {
  return `<p class="journey-activity" data-current-phase="${esc(phase.kind)}"><b id="journey-now">${esc(phase.text)}</b> <span class="phase-time">${phaseTimeHtml(phase, generatedAt, "line")}</span></p>`;
}
