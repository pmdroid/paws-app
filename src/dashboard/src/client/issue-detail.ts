import type { ItemState, StatusStateTimes } from "../contract";
import { esc, itemLabel } from "./format";
import { hoursLabel } from "./state-times";
export function detailGlyph(state: ItemState, label = false): string {
  return `<span data-issue-glyph="${state}"${label ? " data-label" : ""}>${label ? esc(itemLabel(state)) : ""}</span>`;
}

export function detailLine(html: string, attrs = ""): string {
  return `<div class="issue-line"${attrs}>${html}</div>`;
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
        (_, index) =>
          `<i class="h-1 w-3 ${index < segments ? "bg-[var(--accent)]" : "bg-[var(--g4)]"}"></i>`,
      ).join("");
      return `<div><dt>${label}</dt><dd><span class="mr-2 inline-flex gap-0.5" aria-hidden="true">${bar}</span>${esc(hoursLabel(ms))}</dd></div>`;
    })
    .join("")}</dl>`;
}
