import type { StatusAgentCheck } from "../contract";
import { Ellipsis, Maximize2, ChevronDown, FileText, X } from "lucide-react";
import { issueIcon } from "./issue-icons";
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
  details?: {
    mobile: boolean;
    rail: boolean;
    request: string;
    expanded: boolean;
    decisionHref: string;
  };
  back?: string;
  summary: string;
  stages: string;
  simple: string;
  next: string;
  main: string;
  preview?: string;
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
      ? `<button type="button" class="issue-link-button issue-transcript-more" aria-label="Expand transcript" title="Expand transcript" data-action="issue-full" data-full="true">${issueIcon(Maximize2)}</button>`
      : "";
  return `<h2 id="issue-transcript-heading" class="issue-transcript-title"><span>${input.full ? "Full agent transcript" : "Agent transcript"}</span></h2>${action}`;
}

export function setupDisclosure(input: {
  vm: string;
  checks: string;
  counts: readonly StatusAgentCheck[];
  key: string;
  expanded: boolean;
}): string {
  if (!input.vm && !input.checks) return "";
  const passed = input.counts.filter((check) => check.state === "passed").length;
  const count = input.checks ? `${passed} of ${input.counts.length} passed` : "";
  const title = input.checks ? "Setup and agent checks" : "Issue VM setup";
  return `<details class="issue-setup"${input.expanded ? " open" : ""}><summary data-action="section-toggle" data-item="${esc(input.key)}" data-attempt="1" data-open="${input.expanded}">${issueIcon(FileText)}${title}<small>${count}</small>${issueIcon(ChevronDown)}</summary>${input.vm}${input.checks}</details>`;
}

export function issueDialog(id: string, title: string, html: string): string {
  return `<dialog class="issue-dialog" id="${id}" aria-label="${title}"><header><h2>${title}</h2><button type="button" aria-label="Close" data-close-issue-dialog>${issueIcon(X)}</button></header><div>${html}</div></dialog>`;
}

export function issueLayout(slots: IssueLayoutSlots): string {
  const { status } = slots;
  const full = slots.full === true;
  const simple = slots.view === "simple" && !full && slots.simple !== "";
  const details = full ? undefined : slots.details;
  const description = details?.request
    ? `<button type="button" id="issue-request-toggle" class="issue-detail-toggle" data-variant="ghost" data-action="section-toggle" data-item="issue-request:${esc(slots.id)}" data-attempt="1" data-open="${details.expanded}" aria-expanded="${details.expanded}" aria-controls="issue-description">Issue description</button>`
    : "";
  const sidebar = details
    ? `<button type="button" id="issue-rail-toggle" aria-label="${details.rail ? "Hide" : "Show"} details" class="issue-detail-toggle" data-variant="ghost" ${details.mobile ? 'data-issue-dialog="issue-details" aria-haspopup="dialog"' : 'data-action="section-toggle"'} data-item="issue-rail" data-attempt="1" data-open="${details.rail}" aria-expanded="${details.rail}" aria-controls="issue-details"><svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="1.5" y="2" width="13" height="12" rx="2"/><path d="M10 2v12m-5-8 2 2-2 2"/></svg><span>${details.rail ? "Hide" : "Show"} details</span></button>`
    : "";
  const statusLabel = details?.decisionHref
    ? `<a class="issue-decision-link" href="${esc(details.decisionHref)}">${esc(status.label)}</a>`
    : `<span>${esc(status.label)}</span>`;
  const more =
    details && slots.headerActions
      ? `<details class="issue-actions-menu"><summary aria-label="Issue actions">${issueIcon(Ellipsis)}</summary>${slots.headerActions}</details>`
      : slots.headerActions;
  const actions = `<div class="issue-intro-actions">${slot("controls", slots.controls)}${more}</div>`;
  const title = `<h1 class="issue-title">${esc(slots.title)}</h1>`;
  return `<article class="issue-page issue-layout" data-issue-view="${slots.view}"${full ? ' data-issue-full="true"' : ""} data-issue-status="${status.kind}">
    <section class="issue-intro">
      ${slots.back ?? ""}<code class="issue-code">${esc(slots.id)}</code>
      ${details ? `<div class="issue-headline">${title}${actions}</div>` : title}
      ${slot(
        "status",
        `<strong class="issue-status">${detailGlyph(status.glyph)}${statusLabel}</strong>${slots.started ? `<small class="issue-started">${esc(slots.started)}</small>` : ""}${details ? description + sidebar : actions}`,
        "div",
        ' class="issue-status-row"',
      )}
      ${slots.preview ?? ""}
      ${details?.request ? `<div id="issue-description"${details.expanded ? "" : " hidden"}>${details.request}</div>` : ""}
    </section>
    ${slot("summary", slots.summary, "div", ' class="issue-summary"')}
    ${slot("stages", slots.stages, "div", ' class="issue-steps"')}
    ${slot("simple", simple ? `<h2>${esc(slots.current || status.label)}</h2>${slots.simple}` : "", "section", ` class="issue-simple"${simple ? "" : " hidden"}`)}
    <div class="issue-grid">
      <div class="issue-document issue-mode-document">
        ${slot("next", slots.next)}
        ${slot("main", slots.main, "div", ' class="issue-main"')}
      </div>
      ${details?.mobile ? issueDialog("issue-details", "Issue details", slots.rail) : details ? `<div id="issue-details"${details.rail ? "" : " hidden"}>${slots.rail}</div>` : slots.rail}
    </div>
  </article>`;
}
