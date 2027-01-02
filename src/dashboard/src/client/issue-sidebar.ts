import { isAt } from "../work-place";
import { usageSummary, usageBreakdown } from "./run-summary";
import { agentMark } from "./agent-mark";
import { pastAgentName } from "./agents";
import {
  BookMarked,
  Bot,
  ChevronDown,
  ChevronRight,
  Clock3,
  Copy,
  FileDiff,
  Folder,
  GitBranch,
  GitPullRequest,
  History,
  Monitor,
  Server,
  UserRound,
  Waypoints,
  type LucideIcon,
} from "lucide-react";
import type { IssueDetailResponse, StatusRun } from "../contract";
import { esc, safeHref } from "./format";
import { issueIcon } from "./issue-icons";
import { issueVmProperty, issueVmStatus } from "./issue-vms";
import type { IssueView } from "./issue-layout";
import { sectionOpen, type CloseoutView } from "./closeout";
import { agentCost, timeCostToggleKey } from "./issue-time-cost";

function fact(icon: LucideIcon, label: string, value: string): string {
  return `<div class="issue-fact"><dt>${issueIcon(icon)}${label}</dt><dd>${value}</dd></div>`;
}

export function issuePropertiesList(
  { issue: item, project, splitParent }: IssueDetailResponse,
  run: StatusRun | undefined,
  elapsed: string,
  timestamp: string,
): string {
  const rows = [
    fact(UserRound, "Assignee", esc(item.assignee || "Unassigned")),
    fact(UserRound, "Owner", esc(item.owner ?? "Unassigned")),
    ...(item.project ? [fact(Folder, "Project", esc(item.project.name))] : []),
    fact(BookMarked, "Repository", esc(project.repo)),
  ];
  if (item.branch)
    rows.push(
      fact(
        GitBranch,
        "Branch",
        `<code>${esc(item.branch.replace(/\b[0-9A-HJKMNP-TV-Z]{26}\b/g, "…"))}</code><button type="button" class="issue-link-button" data-copy-branch="${esc(item.branch)}" aria-label="Copy branch">${issueIcon(Copy)}</button>`,
      ),
    );
  const agent = run?.agent ?? item.agent;
  rows.push(fact(Bot, "Agent", agentMark(agent) + esc(pastAgentName(agent))));
  rows.push(timestamp);
  if (elapsed) rows.push(fact(Clock3, "Elapsed", esc(elapsed)));
  const pr = item.pr;
  if (pr) {
    const url = safeHref(pr.url);
    const state = isAt(item, "merged")
      ? "Merged"
      : pr.state
        ? pr.state[0]!.toUpperCase() + pr.state.slice(1)
        : "";
    const link = (html: string, path = "") =>
      url
        ? `<a data-issue-link href="${esc(url + path)}" target="_blank" rel="noopener noreferrer">${html}${issueIcon(ChevronRight)}</a>`
        : html;
    rows.push(
      fact(
        GitPullRequest,
        "Pull request",
        link(`<span class="issue-pull-number">#${pr.number}</span> ${state}`),
      ),
    );
    if (pr.size) {
      const { files, additions, deletions } = pr.size;
      rows.push(
        fact(
          FileDiff,
          "Changes",
          link(
            `<span>${files} ${files === 1 ? "file" : "files"}</span><code data-diff="add">+${additions}</code> <code data-diff="del">−${deletions}</code>`,
            "/files",
          ),
        ),
      );
    }
  }
  return `<section><h2>${splitParent ? "Properties" : "Issue details"}</h2><dl>${rows.join("")}</dl></section>`;
}

export function issueRunList(
  { issue: item, issueVm, generatedAt, questions }: IssueDetailResponse,
  run: StatusRun | undefined,
  route: string,
  source: string,
): string {
  const rows = [
    fact(
      Server,
      "Runner",
      run?.runner ? `<code>${esc(run.runner)}</code>` : run ? "Not recorded" : "Not placed yet",
    ),
  ];
  if (issueVm) {
    const [tone, label] = issueVmStatus(issueVm);
    rows.push(
      fact(
        Monitor,
        "Issue VM",
        `<details data-tone="${tone}"><summary>${esc(label)}${issueIcon(ChevronRight)}</summary><div>${issueVmProperty(issueVm, generatedAt)}</div></details>`,
      ),
    );
  }
  const attempt = run?.attempt || item.attempts;
  if (attempt > 0) rows.push(fact(History, "Attempt", String(attempt)));
  if (route) rows.push(fact(Waypoints, "Route", route));
  rows.push(fact(BookMarked, "Source", esc(source)));
  const caption = attempt > 0 ? `Attempt ${attempt}` : "Runner and source";
  const rounds = questions.find((q) => q.itemId === item.id && q.linkAsk?.rounds)?.linkAsk?.rounds;
  const high = rounds?.open.filter((finding) => finding.severity === "P1").length;
  const review = high
    ? `<p>The reviewer flagged ${high} P1 ${high === 1 ? "finding" : "findings"}.</p>`
    : "";
  return `<section class="issue-run-meta">
    <details id="issue-run-properties"><summary><h2>Run details</h2><span>${esc(caption)}</span>${issueIcon(ChevronDown)}</summary><dl>${rows.join("")}</dl></details>
    ${review}</section>`;
}

export function issueUsage(
  snapshot: IssueDetailResponse,
  {
    mode,
    costsOpen,
    breakdown = "",
    closeout,
    limits,
  }: {
    mode: IssueView;
    costsOpen: boolean;
    breakdown?: string;
    closeout: CloseoutView;
    limits: string;
  },
): string {
  const { issue: item, timeCost } = snapshot;
  const spend = snapshot.questions.find((q) => q.itemId === item.id && q.linkAsk?.spend)?.linkAsk
    ?.spend;
  if (!timeCost && !spend && !limits) return "";
  const agent = timeCost?.issue.agent;
  const usd = (n: number) => "$" + n.toFixed(2);
  const budget = (n: number) => (Number.isInteger(n) ? "$" + n : usd(n));
  const defaults = spend ? undefined : snapshot.workspaceLimits;
  const amount = agent?.amounts.length === 1 ? agent.amounts[0] : undefined;
  const dollars =
    spend?.spentUsd ?? (amount?.currency === "USD" ? amount.micros / 1_000_000 : undefined);
  const limit = spend?.budgetUsd ?? defaults?.spendUsd;
  const price = spend ? usd(spend.spentUsd) : agent ? agentCost(agent) : "";
  const boundedSpend = dollars !== undefined && limit !== undefined && limit > 0;
  const total = boundedSpend ? `${price} of ${budget(limit)}` : price;
  const turns = spend?.turns?.count ?? agent?.turns;
  const turnLimit = spend?.turns?.limit ?? defaults?.turns;
  // Why: Only a spend question knows about repository overrides and grants.
  const reference = defaults
    ? ' title="Workspace default. Repository limits and approved increases can differ."'
    : "";
  const usage = (label: string, value: string, count?: number, maximum?: number) => {
    const bounded = maximum !== undefined && maximum > 0 && count !== undefined;
    const meter = bounded
      ? `<meter aria-label="${label}" class="issue-meter-scale" min="0" max="${maximum}" value="${Math.min(maximum, count)}"></meter>`
      : "";
    return `<div class="issue-usage"${bounded ? reference : ""}><div>${label}${value ? `<span>${esc(value)}</span>` : ""}</div>${meter}</div>`;
  };
  const toggle = timeCost
    ? `<button type="button" class="issue-link-button" data-action="section-toggle" data-item="${esc(timeCostToggleKey(item.id, mode))}" data-open="${costsOpen}" data-attempt="1" aria-expanded="${costsOpen}" aria-label="Time and cost breakdown">Time and cost${issueIcon(ChevronRight)}</button>`
    : "";
  const key = `issue-usage:${mode}:${item.id}`;
  const open = sectionOpen(closeout, key, false);
  const turnValue =
    turns === undefined
      ? ""
      : turnLimit && turnLimit > 0
        ? `${turns} of ${turnLimit}`
        : String(turns);
  const caption = [
    total,
    turns === undefined ? "" : `${turnValue} ${turns === 1 && !turnLimit ? "turn" : "turns"}`,
  ]
    .filter(Boolean)
    .join(" · ");
  const summary = timeCost
    ? usageSummary(timeCost, price, turns ?? 0)
    : `<h2>Usage</h2><span>${esc(caption)}</span>${issueIcon(ChevronDown)}`;
  return `<section${timeCost ? ' class="run-digest"' : ""}><details class="issue-rail-usage"${open ? " open" : ""}><summary data-action="section-toggle" data-item="${esc(key)}" data-attempt="1" data-open="${open}"${reference}>${summary}</summary>
    ${timeCost ? usageBreakdown(timeCost) : ""}
    ${price && (!timeCost || boundedSpend) ? usage("Agent spend", boundedSpend ? total : price, dollars, limit) : ""}
    ${turns === undefined || (timeCost && !turnLimit) ? "" : usage("Turns", turnValue, turns, turnLimit)}
    ${limits && price ? `<details id="issue-usage-limits"><summary>View limits</summary>${limits}</details>` : limits}${toggle}${breakdown}</details></section>`;
}
