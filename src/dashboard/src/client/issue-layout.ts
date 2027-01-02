import { activeMergeRepair } from "./journey";
import { mobileDetails } from "./issue-details";
import type { IssueDetailResponse, StatusAgentCheck } from "../contract";
import { ChevronDown, FileText, X } from "lucide-react";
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

export function phaseTab(data?: IssueDetailResponse | null): IssueTab {
  if (!data) return "issue";
  const item = data.issue;
  const run = data.runs.find(
    (r) => r.id === item.runId || (item.runId && r.attempts?.includes(item.runId)),
  );
  if (item.state === "completed" || item.state === "merged")
    return data.evidence.length ? "artifacts" : "issue";
  if (item.state === "stopped") return "history";
  if (
    item.state === "awaiting_input" ||
    data.questions.some((q) => q.itemId === item.id && (q.answerable || q.linkAsk)) ||
    item.doing?.kind === "paused" ||
    run?.usagePause ||
    run?.state === "paused"
  )
    return "issue";
  if (item.state === "queued" || item.doing?.kind === "vm" || item.doing?.phase === "preparing")
    return "issue";
  if (
    item.state === "verifying" ||
    item.state === "merge_queue" ||
    data.agentChecks?.some((c) => c.state === "running")
  )
    return "checks";
  if (activeMergeRepair(item)) return "issue";
  if (item.state === "running" || item.state === "planning") return run ? "transcript" : "issue";
  if (
    item.state === "needs_human" &&
    (data.agentChecks?.some((c) => c.state === "failed") ||
      data.verdicts.some(
        (v) =>
          v.itemId === item.id &&
          (!v.runId || v.runId === run?.id || run?.attempts?.includes(v.runId)) &&
          v.checks.some((c) => c.state === "failed"),
      ))
  )
    return "checks";
  return "issue";
}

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
  id: string;
  title: string;
  status: IssueStatus;
  current: string;
  details?: {
    mobile: boolean;
    toolbar?: ((actions: string) => void) | undefined;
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
  const simple = slots.view === "simple" && slots.simple !== "";
  const { details } = slots;
  const actions = `<div class="issue-intro-actions">${slot("controls", slots.controls)}${details?.mobile ? mobileDetails() : ""}</div>`;
  details?.toolbar?.(actions);
  const title = `<h1 class="issue-title">${esc(slots.title)}</h1>`;
  return `<article class="issue-page issue-layout" data-issue-view="${slots.view}" data-issue-status="${status.kind}">
    <section class="issue-intro">
      ${slots.back ?? ""}<code class="issue-code">${esc(slots.id)}</code>
      ${details ? `<div class="issue-headline">${title}${details.toolbar ? "" : actions}</div>` : title}
      ${details?.toolbar ? '<p id="issue-control-status" class="muted" role="status"></p>' : ""}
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
