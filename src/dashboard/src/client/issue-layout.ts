import { esc } from "./format";
import type { IssueStatus } from "./issue-status";
import { detailGlyph } from "./issue-detail";

export type IssueView = "simple" | "detailed";

export interface IssueLayoutSlots {
  view: IssueView;
  full?: boolean;
  id: string;
  title: string;
  status: IssueStatus;
  current: string;
  /* Invariant: "Started at 21:34 UTC", or empty before the work has a time. */
  started: string;
  headerActions: string;
  back?: string;
  summary: string;
  stages: string;
  simple: string;
  next: string;
  main: string;
  controls: string;
  rail: string;
}

export const ISSUE_SLOTS = [
  "status",
  "summary",
  "stages",
  "simple",
  "next",
  "controls",
  "main",
  "rail",
] as const;

export type IssueSlot = (typeof ISSUE_SLOTS)[number];

function slot(name: IssueSlot, html: string, tag = "div", attrs = ""): string {
  return `<${tag} data-issue-slot="${name}"${attrs}>${html}</${tag}>`;
}

export interface IssueViewToggle {
  label: "Simple view" | "Detailed view" | "Back to issue";
  action: "issue-mode" | "issue-full";
  value: string;
}

export function viewToggle(view: IssueView, full = false): IssueViewToggle {
  if (full) return { label: "Back to issue", action: "issue-full", value: "false" };
  return view === "detailed"
    ? { label: "Simple view", action: "issue-mode", value: "simple" }
    : { label: "Detailed view", action: "issue-mode", value: "detailed" };
}

const ARROW =
  '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12 12 4M4 4h8v8"></path></svg>';

export function transcriptHeading(input: {
  full?: boolean | undefined;
  run: boolean;
  transcriptHref: string | null;
}): string {
  const action = input.full
    ? input.transcriptHref
      ? `<a class="issue-transcript-more" href="${esc(input.transcriptHref)}" target="_blank" rel="noopener">Open full transcript ${ARROW}</a>`
      : ""
    : input.run
      ? `<button type="button" class="issue-link-button issue-transcript-more" data-action="issue-full" data-full="true">Full transcript ${ARROW}</button>`
      : "";
  return `<h2 id="issue-transcript-heading" class="issue-transcript-title"><span>${input.full ? "Full agent transcript" : "Agent transcript"}</span>${action}</h2>`;
}

export function issueLayout(slots: IssueLayoutSlots): string {
  const { status } = slots;
  const full = slots.full === true;
  const simple = slots.view === "simple" && !full && slots.simple !== "";
  return `<article class="issue-page issue-layout" data-issue-view="${slots.view}"${full ? ' data-issue-full="true"' : ""} data-issue-status="${status.kind}">
    <section class="issue-intro">
      ${slots.back ?? ""}<code class="issue-code">${esc(slots.id)}</code>
      <h1 class="issue-title">${esc(slots.title)}</h1>
      ${slot(
        "status",
        `<strong class="issue-status">${detailGlyph(status.glyph)}<span>${esc(status.label)}</span></strong>${slots.started ? `<small class="issue-started">${esc(slots.started)}</small>` : ""}<div class="issue-intro-actions">${slot("controls", slots.controls)}${slots.headerActions}</div>`,
        "div",
        ' class="issue-status-row"',
      )}
    </section>
    ${slot("summary", slots.summary, "div", ' class="issue-summary"')}
    ${slot("stages", slots.stages, "div", ' class="issue-steps"')}
    ${slot("simple", simple ? `<h2>${esc(slots.current || status.label)}</h2>${slots.simple}` : "", "section", ` class="issue-simple"${simple ? "" : " hidden"}`)}
    <div class="issue-grid">
      <div class="issue-document issue-mode-document">
        ${slot("next", slots.next)}
        ${slot("main", slots.main, "div", ' class="issue-main"')}
      </div>
      ${slots.rail}
    </div>
  </article>`;
}
