import { esc } from "./format";
import type { IssueStatus } from "./issue-status";
import { detailGlyph } from "./issue-detail";

export type IssueView = "simple" | "detailed";

export interface IssueLayoutSlots {
  view: IssueView;
  id: string;
  title: string;
  status: IssueStatus;
  current: string;
  headerActions: string;
  summary: string;
  stages: string;
  next: string;
  main: string;
  controls: string;
  rail: string;
}

export const ISSUE_SLOTS = [
  "status",
  "summary",
  "stages",
  "next",
  "controls",
  "main",
  "rail",
] as const;

export type IssueSlot = (typeof ISSUE_SLOTS)[number];

function slot(name: IssueSlot, html: string, tag = "div", attrs = ""): string {
  return `<${tag} data-issue-slot="${name}"${attrs}>${html}</${tag}>`;
}

export function viewToggle(view: IssueView): string {
  const detailed = view === "detailed";
  return `<div class="issue-view-toggle" role="group" aria-label="Issue view">${(
    [
      ["simple", "Simple"],
      ["detailed", "Detailed"],
    ] as const
  )
    .map(
      ([mode, label]) =>
        `<button type="button" id="issue-view-${mode}" class="closeout-chip" data-action="issue-mode" data-mode="${mode}" aria-pressed="${(mode === "detailed") === detailed}">${label}</button>`,
    )
    .join("")}</div>`;
}

export function issueLayout(slots: IssueLayoutSlots): string {
  const { status } = slots;
  const current =
    slots.current && slots.current !== status.label
      ? `<span class="issue-status-current">${esc(slots.current)}</span>`
      : "";
  return `<article class="issue-page issue-page-focused issue-layout" data-issue-view="${slots.view}" data-issue-status="${status.kind}">
    <div class="issue-document issue-mode-document">
      <header class="issue-heading">
        <div class="issue-id-row"><span class="lin-id">${esc(slots.id)}</span>${slots.headerActions}</div>
        <h1 class="issue-title">${esc(slots.title)}</h1>
        ${slot("status", `${detailGlyph(status.glyph)}<strong>${esc(status.label)}</strong>${current}${viewToggle(slots.view)}`, "div", ' class="issue-status-row"')}
        ${slot("summary", slots.summary, "div", ' class="issue-summary"')}
      </header>
      ${slot("stages", slots.stages)}
      ${slot("next", slots.next)}
      ${slot("controls", slots.controls)}
      ${slot("main", slots.main, "div", ' class="issue-main"')}
    </div>
    ${slot("rail", slots.rail, "aside", ' class="issue-rail" aria-label="Checks and details"')}
  </article>`;
}
