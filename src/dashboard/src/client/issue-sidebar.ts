import {
  BookMarked,
  Bot,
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
import { agentCost, timeCostToggleKey } from "./issue-time-cost";

function fact(icon: LucideIcon, label: string, value: string): string {
  return `<div class="issue-fact"><dt>${issueIcon(icon)}${label}</dt><dd>${value}</dd></div>`;
}

export function issuePropertiesList({
  issue: item,
  project,
  splitParent,
}: IssueDetailResponse): string {
  const owner = item.owner;
  const initials = owner
    ?.split(/\s+/)
    .slice(0, 2)
    .map((part) => part[0])
    .join("")
    .toUpperCase();
  const avatar = initials
    ? `<span class="issue-avatar" aria-hidden="true">${esc(initials)}</span>`
    : "";
  const rows = [
    fact(UserRound, "Owner", avatar + esc(owner ?? "Unassigned")),
    fact(Folder, "Project", esc(item.project?.name ?? "No project")),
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
  const pr = item.pr;
  if (pr) {
    const url = safeHref(pr.url);
    const state =
      item.state === "merged"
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
  return `<h2>${splitParent ? "Properties" : "Issue details"}</h2><dl>${rows.join("")}</dl>`;
}

export function issueRunList(
  { issue: item, issueVm, generatedAt }: IssueDetailResponse,
  run: StatusRun | undefined,
  elapsed: string,
  route: string,
): string {
  const rows = [
    fact(Bot, "Agent", esc(run?.agent ?? item.agent)),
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
  if (elapsed) rows.push(fact(Clock3, "Elapsed", esc(elapsed)));
  if (route) rows.push(fact(Waypoints, "Route", route));
  return `<h2>Run details</h2><dl class="issue-run-details">${rows.join("")}</dl>`;
}

export function issueSource(source: string): string {
  return `<dl class="issue-source">${fact(BookMarked, "Source", esc(source))}</dl>`;
}

export function issueUsage(snapshot: IssueDetailResponse, expanded: boolean): string {
  const { issue: item, timeCost } = snapshot;
  const spend = snapshot.questions.find((q) => q.itemId === item.id && q.linkAsk?.spend)?.linkAsk
    ?.spend;
  if (!timeCost && !spend) return "";
  const agent = timeCost?.issue.agent;
  const usd = (n: number) => "$" + n.toFixed(2);
  const usage = (
    label: string,
    value: string,
    count?: number,
    limit?: number,
    units: (n: number) => string = String,
  ) => {
    const bounded = limit !== undefined && limit > 0 && count !== undefined;
    // Why: Only a spend question knows about repository overrides and grants.
    const reference =
      bounded && !spend
        ? ' title="Workspace default. Repository limits and approved increases can differ."'
        : "";
    return `<div class="issue-usage"${reference}><div>${label}<span><b>${esc(value)}</b>${bounded ? " / " + units(limit) : ""}</span></div>${bounded ? `<meter aria-label="${label}" class="issue-meter-scale" min="0" max="${limit}" value="${Math.min(limit, count)}"></meter>` : ""}</div>`;
  };
  const defaults = spend ? undefined : snapshot.workspaceLimits;
  const amount = agent?.amounts.length === 1 ? agent.amounts[0] : undefined;
  const dollars = amount?.currency === "USD" ? amount.micros / 1_000_000 : undefined;
  const turns = spend?.turns?.count ?? agent?.turns;
  const price = spend ? usd(spend.spentUsd) : agent ? agentCost(agent) : "";
  const toggle = timeCost
    ? `<button type="button" class="issue-link-button" data-action="section-toggle" data-item="${esc(timeCostToggleKey(item.id, "detailed"))}" data-open="${expanded}" data-attempt="1" aria-expanded="${expanded}" aria-label="Time and cost breakdown">Details${issueIcon(ChevronRight)}</button>`
    : "";
  return `<h2>Usage${toggle}</h2>${turns === undefined ? "" : usage("Turns", String(turns), turns, spend?.turns?.limit ?? defaults?.turns)}${usage("Agent spend", price, spend?.spentUsd ?? dollars, spend?.budgetUsd ?? defaults?.spendUsd, (n) => (Number.isInteger(n) ? "$" + n : usd(n)))}`;
}
