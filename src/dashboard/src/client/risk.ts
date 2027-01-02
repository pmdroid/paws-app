import type { RiskList, StatusItemRisk } from "../contract";
import { esc } from "./format";
import { ChevronDown } from "lucide-react";
import { issueIcon } from "./issue-icons";

const LISTS: Record<RiskList, string> = {
  "built-in": "Paws built-in globs",
  settings: "the repository's own list",
  file: ".paws/high-risk-paths",
  "rule-files": "the choice of who approves Paws' rule files",
};

export function riskCard(risk: StatusItemRisk | null | undefined, inHistory = false): string {
  if (!risk) return "";
  const tier =
    risk.tier === "high"
      ? '<span class="tag failed">High</span>'
      : risk.tier === "normal"
        ? '<span class="tag passed">Normal</span>'
        : '<span class="tag">Not classified</span>';
  const summary = riskReason(risk);
  const paths = risk.paths.length
    ? `<ul class="risk-paths">${risk.paths
        .map(
          (entry) =>
            `<li><code>${esc(entry.path)}</code><span class="muted">${esc(
              entry.lists.length
                ? `Matched by ${entry.lists.map((list) => LISTS[list]).join(" and ")}`
                : "Matched list not recorded",
            )}</span></li>`,
        )
        .join("")}</ul>`
    : "";
  const content = `<p>${summary}</p>${paths}${risk.approval || risk.tier === "high" ? `<p>${esc(risk.approval ?? "Manual approval required")}</p>` : ""}<p class="risk-review">${securityReviewLine(risk)}</p><p class="muted">A person approves changes to files in every <code>.agents</code>, <code>.paws</code> and <code>.rulecheck</code> folder, and to files that the Closeout policy loads from elsewhere, before the merge, unless <code>merge.rule_files</code> in the repository's <code>.agents/paws.yaml</code> leaves them to the checks. A check in <code>.agents/closeout.yaml</code> can ask about other files before the pull request opens.</p>`;
  const title = `<h2 id="risk-heading">Risk</h2>${tier}`;
  if (inHistory) {
    const open = risk.tier === "high" || risk.approval || risk.securityReview?.state === "failed";
    return `<details id="risk-tier" class="work-disclosure"${open ? " open" : ""}><summary>${title}${issueIcon(ChevronDown)}</summary>${content}</details>`;
  }
  return `<section id="risk-tier" class="card risk-card" aria-labelledby="risk-heading"><div class="row wrap">${title}</div>${content}</section>`;
}

export function riskReason(risk: StatusItemRisk): string {
  const commit = risk.head ? ` <span class="mono">${esc(risk.head.slice(0, 7))}</span>` : "";
  return risk.tier === null
    ? "Paws classifies the risk when Closeout accepts a commit."
    : risk.tier === "high"
      ? `Commit${commit} changes ${risk.paths.length} high-risk ${risk.paths.length === 1 ? "path" : "paths"}.`
      : `Commit${commit} changes no high-risk path.`;
}

export function securityReviewLine(risk: StatusItemRisk): string {
  const review = risk.securityReview;
  if (review === null) return "No security review in this repository's Closeout policy.";
  const commit =
    review.head && risk.head && review.head !== risk.head
      ? ` for commit <span class="mono">${esc(review.head.slice(0, 7))}</span>`
      : "";
  const detail = review.detail ? `: ${esc(review.detail.replace(/\.$/, ""))}` : "";
  switch (review.state) {
    case "skipped":
      return `Security review skipped${commit}: ${
        review.detail === null || review.code === "no_path_matches"
          ? "no high-risk path"
          : esc(review.detail.replace(/\.$/, ""))
      }.`;
    case "passed":
      return `Security review ran${commit}: passed.`;
    case "failed":
      return `Security review ran${commit}: failed${detail}.`;
    case "running":
      return `Security review running${commit}.`;
    case "pending":
      return `Security review waiting to run${commit}.`;
    default:
      return `Security review ${review.state}${commit}${detail}.`;
  }
}
