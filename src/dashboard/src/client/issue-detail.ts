import type { IssueDetailResponse, ItemState, StatusItem, StatusStateTimes } from "../contract";
import { esc } from "./format";
import { hoursLabel } from "./state-times";
import { gridRow, statusGlyph } from "./ui/design-row-markup";

export function detailGlyph(state: ItemState): string {
  return statusGlyph({ state, glyphOnly: true });
}

export function detailLine(
  html: string,
  props: { className?: string; role?: string } = {},
): string {
  return gridRow({ ...props, className: `issue-line ${props.className ?? ""}` }, html);
}

export function detailToggle(key: string, open: boolean, label: string): string {
  return `<button class="issue-text-action" type="button" data-action="section-toggle" data-item="${esc(key)}" data-attempt="1" data-open="${open}" aria-expanded="${open}">${esc(label)}</button>`;
}

export function issueCi(snapshot: IssueDetailResponse, item: StatusItem): string {
  const entry = snapshot.mergeQueue.find((candidate) => candidate.itemId === item.id);
  if (item.pr?.ci?.state === "passed") return "CI passed";
  if (item.pr?.ci?.state === "failed") {
    const { failed } = item.pr.ci;
    return failed.length ? `CI failed: ${failed.join(", ")}` : "CI failed";
  }
  if (entry?.waitingFor === "ci") {
    const progress = /(\d+) of (\d+) checks/.exec(entry.detail ?? "");
    if (progress) return `CI ${progress[1]} of ${progress[2]}`;
  }
  if (item.pr?.ci?.state === "pending" || entry?.waitingFor === "ci") return "CI running";
  return "";
}

export function timeInState(times: StatusStateTimes | undefined): string {
  if (!times) return "";
  const duration = (...states: string[]) =>
    times.states.reduce((total, entry) => total + (states.includes(entry.state) ? entry.ms : 0), 0);
  const rows = [
    { label: "Working", ms: duration("running") },
    { label: "Closeout", ms: duration("verifying") },
    { label: "Queue", ms: duration("queued", "merge_queue") },
  ];
  const max = Math.max(1, ...rows.map(({ ms }) => ms));
  return `<h2>Time in state</h2><dl class="issue-facts-grid">${rows
    .map(({ label, ms }) => {
      const segments = ms ? Math.ceil((ms / max) * 5) : 0;
      const bar = Array.from(
        { length: 5 },
        (_, index) => `<i${index < segments ? " data-filled" : ""}></i>`,
      ).join("");
      return `<div><dt>${label}</dt><dd><span class="issue-time-bar" aria-hidden="true">${bar}</span>${esc(hoursLabel(ms))}</dd></div>`;
    })
    .join("")}</dl>`;
}
