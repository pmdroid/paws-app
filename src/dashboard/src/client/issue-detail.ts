import type { Where } from "../../../core";
import type { StatusRequest, StatusStateTimes, StatusUntrustedFeedback } from "../contract";
import { ago, esc, safeHref } from "./format";
import { viewOnCodeHost } from "./running-code-host";
import { hoursLabel } from "./state-times";
import type { GlyphState } from "./ui/design";

export function detailGlyph(state: GlyphState, label = ""): string {
  return `<span data-issue-glyph="${state}"${label ? " data-label" : ""}>${esc(label)}</span>`;
}

export function detailLine(html: string, attrs = ""): string {
  return `<div class="issue-line"${attrs}>${html}</div>`;
}

export function timeInState(times: StatusStateTimes | undefined): string {
  if (!times) return "";
  const duration = (...states: Where[]) =>
    times.states.reduce((total, entry) => total + (states.includes(entry.state) ? entry.ms : 0), 0);
  const rows = [
    { label: "Working", ms: duration("agent") },
    { label: "Closeout", ms: duration("closeout") },
    { label: "Queue", ms: duration("slot", "delivery") },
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

const FEEDBACK_KIND: Record<StatusUntrustedFeedback["kind"], string> = {
  review: "Review",
  review_comment: "Line comment",
  issue_comment: "Comment",
  review_reply: "Review reply",
};

export function untrustedFeedbackSection(
  feedback: readonly StatusUntrustedFeedback[] | undefined,
  now: string,
): string {
  if (!feedback?.length) return "";
  const rows = feedback.map((entry) => {
    const href = entry.url ? safeHref(entry.url) : null;
    const reason = entry.linked ? "Can't push to the repository" : "Not a Paws member";
    return `<li class="border-t border-[var(--g4)] py-3"><div class="flex flex-wrap items-baseline gap-x-2"><b>${esc(entry.authorLogin ?? "Unknown author")}</b><span class="issue-meta">${esc(FEEDBACK_KIND[entry.kind])} · ${esc(ago(entry.createdAt, now))} · ${reason}</span>${href ? `<a class="issue-text-action ml-auto" href="${esc(href)}">${viewOnCodeHost()}</a>` : ""}</div><p class="mt-1 whitespace-pre-wrap break-words" data-feedback-body>${esc(entry.body.trim() || "(no text)")}</p></li>`;
  });
  return `<section class="issue-line-section" id="issue-untrusted-feedback" aria-labelledby="untrusted-feedback-heading"><h2 id="untrusted-feedback-heading">Feedback not sent to the agent</h2><ul class="mt-2" role="list">${rows.join("")}</ul><p class="issue-meta mt-2">To pass it on, send the agent a message on this page.</p></section>`;
}

export function requestSection(request: StatusRequest | undefined): string {
  if (!request) return "";
  const text = (value: string) =>
    `<p class="mt-1 whitespace-pre-wrap break-words">${esc(value)}</p>`;
  const acceptance = request.acceptanceCriteria
    ? `<h3 class="mt-3">Acceptance criteria</h3>${text(request.acceptanceCriteria)}`
    : "";
  return `<section class="issue-line-section" id="issue-request" aria-labelledby="issue-request-heading"><h2 id="issue-request-heading">Request</h2>${request.description ? `<div data-request-description>${text(request.description)}</div>` : ""}${acceptance ? `<div data-request-acceptance>${acceptance}</div>` : ""}</section>`;
}
