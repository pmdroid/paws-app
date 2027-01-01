import { mobileDetails } from "./issue-details";
import type { StatusAgentCheck } from "../contract";
import { Maximize2, ChevronDown, FileText, X } from "lucide-react";
import { issueIcon } from "./issue-icons";
import { esc } from "./format";
import type { IssueStatus } from "./issue-status";

export type IssueView = "simple" | "detailed";

const SECTIONS = {
  issue: "Issue",
  transcript: "Transcript",
  checks: "Checks",
  artifacts: "Artifacts",
  history: "Run history",
};
export type IssueTab = keyof typeof SECTIONS;

export function issueTab(hash: string): IssueTab {
  if (hash === "#history" || hash === "#issue-history") return "history";
  if (hash === "#artifacts") return "artifacts";
  if (hash === "#transcript") return "transcript";
  if (hash === "#checks" || hash === "#issue-closeout") return "checks";
  return "issue";
}

function issueTabs(active: IssueTab, waiting: boolean): string {
  const tabs = (Object.keys(SECTIONS) as IssueTab[])
    .map((tab) => {
      const label =
        tab === "history"
          ? `<span class="history-long">${SECTIONS[tab]}</span><span class="history-short">History</span>`
          : SECTIONS[tab];
      const attention =
        tab === "issue" && waiting && active !== tab
          ? '<span class="issue-attention" aria-label="Waiting for input"></span>'
          : "";
      return `<button type="button" id="issue-tab-${tab}" role="tab" aria-selected="${active === tab}" aria-controls="issue-panel" tabindex="${active === tab ? 0 : -1}" data-action="issue-tab" data-tab="${tab}"${tab === "history" ? ` aria-label="${SECTIONS[tab]}"` : ""}>${label}${attention}</button>`;
    })
    .join("");
  return `<div class="issue-tabs" role="tablist" aria-label="Issue sections">${tabs}</div>`;
}

export interface IssueLayoutSlots {
  tab?: IssueTab | undefined;
  view: IssueView;
  full?: boolean;
  id: string;
  title: string;
  status: IssueStatus;
  current: string;
  details?: {
    mobile: boolean;
    rail: boolean;
  };
  back?: string;
  stages: string;
  simple: string;
  next: string;
  main: string;
  preview?: string;
  controls: string;
  rail: string;
}

export const ISSUE_SLOTS = [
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

export function transcriptHeading(input: {
  full?: boolean | undefined;
  run: boolean;
  transcriptHref: string | null;
}): string {
  const action =
    !input.full && input.run
      ? `<button type="button" class="issue-link-button issue-transcript-more" aria-label="Expand transcript" title="Expand transcript" data-action="issue-full" data-full="true">${issueIcon(Maximize2)}</button>`
      : "";
  return `<h2 id="issue-transcript-heading" class="issue-transcript-title"><span>${input.full ? "Full agent transcript" : "Agent transcript"}</span></h2>${action}`;
}

export function agentChecksDisclosure(input: {
  checks: string;
  counts: readonly StatusAgentCheck[];
  key: string;
  expanded: boolean;
}): string {
  if (!input.checks) return "";
  const passed = input.counts.filter((check) => check.state === "passed").length;
  const count = `${passed} of ${input.counts.length} passed`;
  return `<details class="issue-setup"${input.expanded ? " open" : ""}><summary id="issue-setup-toggle" data-action="section-toggle" data-item="${esc(input.key)}" data-attempt="1" data-open="${input.expanded}">${issueIcon(FileText)}Agent checks<small>${count}</small>${issueIcon(ChevronDown)}</summary>${input.checks}</details>`;
}

function issueDialog(id: string, title: string, html: string): string {
  return `<dialog class="issue-dialog" id="${id}" aria-label="${title}"><header><h2>${title}</h2><button type="button" aria-label="Close" data-close-issue-dialog>${issueIcon(X)}</button></header><div>${html}</div></dialog>`;
}

export function issueLayout(slots: IssueLayoutSlots): string {
  const { status } = slots;
  const full = slots.full === true;
  const simple = slots.view === "simple" && !full && slots.simple !== "";
  const details = full ? undefined : slots.details;
  const actions = `<div class="issue-intro-actions">${slot("controls", slots.controls)}${details?.mobile ? mobileDetails() : ""}</div>`;
  const title = `<h1 class="issue-title">${esc(slots.title)}</h1>`;
  return `<article class="issue-page issue-layout" data-issue-view="${slots.view}"${full ? ' data-issue-full="true"' : ""} data-issue-status="${status.kind}">
    <section class="issue-intro">
      ${slots.back ?? ""}<code class="issue-code">${esc(slots.id)}</code>
      ${details ? `<div class="issue-headline">${title}${actions}</div>` : title}
      ${slots.preview ?? ""}
      ${slots.tab ? issueTabs(slots.tab, status.kind === "decision") : ""}
    </section>
    ${slot("stages", slots.stages, "div", ' class="issue-steps"')}
    ${slot("simple", simple ? `<h2>${esc(slots.current || status.label)}</h2>${slots.simple}` : "", "section", ` class="issue-simple"${simple ? "" : " hidden"}`)}
    <div class="issue-grid">
      <div class="issue-document issue-mode-document"${slots.tab ? ` id="issue-panel" role="tabpanel" aria-labelledby="issue-tab-${slots.tab}" tabindex="0"` : ""}>
        ${slot("next", slots.next)}
        ${slot("main", slots.main, "div", ' class="issue-main"')}
      </div>
      ${details?.mobile ? issueDialog("issue-details", "Issue details", slots.rail) : details ? `<div id="issue-details"${details.rail ? "" : " hidden"}>${slots.rail}</div>` : slots.rail}
    </div>
  </article>`;
}
