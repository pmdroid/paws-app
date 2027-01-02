import type { StatusCheck, StatusCheckWait, StatusPrCiWait } from "../contract";
import { durationLabel, esc, safeHref } from "./format";

const QUIET_MS = 10 * 60_000;

function age(ms: number): string {
  return ms < 60_000 ? `${Math.floor(ms / 1000)} s` : `${Math.floor(ms / 60_000)} min`;
}

function clockText(kind: string, ms: number): string {
  if (kind === "elapsed") return durationLabel(ms);
  if (kind === "wait") return age(ms);
  if (kind === "output") return `updated ${Math.floor(ms / 1000)} s ago`;
  return ms >= QUIET_MS ? `quiet for ${age(ms)}` : `active ${age(ms)} ago`;
}

function liveTime(kind: string, since: number, now: number): string {
  if (!Number.isFinite(since)) return "";
  const ms = Math.max(0, now - since);
  const warning = kind === "activity" && ms >= QUIET_MS ? ' class="closeout-quiet"' : "";
  return `<span data-closeout-clock="${kind}" data-since="${since}"${warning}>${clockText(kind, ms)}</span>`;
}

type CloseoutClock = {
  getAttribute(name: string): string | null;
  textContent: string | null;
  classList: { toggle(name: string, force: boolean): boolean };
};

export function tickCloseoutTimes(
  root: { querySelectorAll(selector: string): Iterable<CloseoutClock> },
  now = Date.now(),
): void {
  for (const clock of root.querySelectorAll("[data-closeout-clock]")) {
    const kind = clock.getAttribute("data-closeout-clock")!;
    const ms = Math.max(0, now - Number(clock.getAttribute("data-since")));
    const text = clockText(kind, ms);
    if (clock.textContent !== text) clock.textContent = text;
    if (kind === "activity") clock.classList.toggle("closeout-quiet", ms >= QUIET_MS);
  }
}

export function ciWaitLine(
  wait: Extract<StatusCheckWait, { kind: "ci" }> | StatusPrCiWait,
  now = Date.now(),
): string {
  const href = wait.runUrl && safeHref(wait.runUrl);
  const run = href && /\/actions\/runs\/(\d+)(?:[/?#]|$)/.exec(href);
  const label =
    wait.kind === "pr_ci"
      ? "waiting for PR CI"
      : href
        ? `waiting for CI to finish test on <code>${esc(wait.head.slice(0, 7))}</code>`
        : "waiting for CI to start";
  return `${label} · ${liveTime("wait", Date.parse(wait.since), now)}${href ? ` · <a class="issue-text-action" href="${esc(href)}">${run ? `run #${run[1]}` : "CI run"}</a>` : ""}`;
}

export function elapsedClock(check: StatusCheck, snapshotTime: number, now: number): string {
  return typeof check.elapsedMs === "number"
    ? liveTime("elapsed", snapshotTime - check.elapsedMs, now)
    : "";
}

export function liveCheckDetails(
  check: StatusCheck,
  snapshotTime: number | null,
  now: number,
): string {
  return [
    check.runner && esc(check.runner),
    check.waiting
      ? check.waiting.kind === "ci"
        ? ciWaitLine(check.waiting, now)
        : esc(check.waiting.line)
      : snapshotTime === null
        ? ""
        : elapsedClock(check, snapshotTime, now),
    check.lastActivityAt && liveTime("activity", Date.parse(check.lastActivityAt), now),
    check.kind === "review" && check.lastAction && `last: ${esc(check.lastAction)}`,
    check.state === "running" &&
      check.liveTail &&
      check.id === "test" &&
      check.selectedFileCount != null &&
      `${check.selectedFileCount} ${check.selectedFileCount === 1 ? "file" : "files"}`,
    check.state === "running" &&
      check.liveTail &&
      check.liveAt != null &&
      liveTime("output", check.liveAt, now),
  ]
    .filter(Boolean)
    .join(" · ");
}
