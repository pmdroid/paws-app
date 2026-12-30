import {
  FINDING_GROUPS_API_PATH,
  type FindingGroupsResponse,
  type FindingGroupAction,
  type FindingGroupView,
} from "../finding-groups";
import { DISMISS_REASON_LIMIT, FINDING_SEVERITIES } from "../findings";
import { esc } from "./format";
import { ChevronRight, Layers } from "lucide-react";
import { icon } from "./work-pages";

/* Why: Markup that is already in the design system's classes, so the theme leaves it alone. */
export function plain(html: string): string {
  return `<div data-design-primitive="">${html}</div>`;
}

export function controls(html: string): string {
  return `<div class="ds-markup-slot">${html}</div>`;
}

export function compactAge(since: number, now: number): string {
  if (!Number.isFinite(since)) return "—";
  const minutes = Math.max(0, Math.floor((now - since) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  return minutes < 1440 ? `${Math.floor(minutes / 60)}h` : `${Math.floor(minutes / 1440)}d`;
}

/* Why: "2026-10-28 09:30": findings span days, so the date shows with the time. */
export function utcDate(at: string | number): string {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString().slice(0, 16).replace("T", " ");
}

export function findingPlace(finding: { path: string; lines: string }): string {
  return finding.lines ? `${finding.path}:${finding.lines}` : finding.path;
}

export function severityLabel(severity: string): string {
  return `<span class="wp-level" data-level="${esc(severity)}" data-severity="${esc(severity)}">${esc(severity)}</span>`;
}

export type FindingsRow = {
  key: string;
  attributes?: string;
  severity: string;
  title: string;
  location: string;
  outcome: string;
  repository: string;
  reference: string;
  age: string;
  detail: () => string;
};

export type FindingsPosition = { open: string | null; selected: string | null };

export function findingsList(rows: FindingsRow[], open: string | null, grouped: boolean): string {
  const current = rows.find((row) => row.key === open) ?? rows[0];
  if (!current) return "";
  const columns = grouped ? ["Group", "Findings", "Last seen"] : ["Finding", "Issue", "Last seen"];
  const list = rows
    .map((row) => {
      const active = current === row;
      const badge = row.outcome
        ? `<span class="findings-outcome">${esc(row.outcome)}</span> · `
        : "";
      return `<button type="button" class="wp-finding" id="${esc(row.key)}"${row.attributes ?? ""} data-findings-open="${esc(row.key)}" aria-pressed="${active}" data-selected="${active}" aria-label="${esc(grouped ? row.title : row.location)}">
    ${severityLabel(row.severity)}
    <span class="ov-name"><b>${esc(row.title)}</b><small>${badge}${esc(row.location)}</small></span>
    <code>${esc(row.reference)}</code><time>${row.age}</time>${icon(ChevronRight)}
   </button>`;
    })
    .join("");
  return `<div class="wp-split"><div><div class="wp-finding wp-labels">${columns.map((s) => `<span>${s}</span>`).join("")}</div>${list}</div>
  <div class="wp-rail wp-review" data-finding-preview="${esc(current.key)}">
   <div class="line wp-meta">${grouped ? icon(Layers) : severityLabel(current.severity)}${esc(current.outcome || "Open")}<small>${esc(current.repository)}</small></div>
   <h2>${esc(current.title)}</h2>
   <div class="wp-report">${grouped ? "" : `<code>${esc(current.location)}</code>`}${current.detail()}</div>
  </div></div>`;
}

export function findingsFacts(facts: readonly (readonly [string, string])[]): string {
  return `<dl>${facts.map(([name, value]) => `<div class="line"><dt>${name}</dt><dd>${value}</dd></div>`).join("")}</dl>`;
}

export function dismissForm(attribute: string, label: string, button: string, busy: boolean) {
  return `<form class="findings-dismiss" ${attribute}>${controls(`<input name="reason" type="text" required maxlength="${DISMISS_REASON_LIMIT}" aria-label="${label}" placeholder="${label}" autocomplete="off" /><button class="btn" type="submit"${busy ? " disabled" : ""}>${button}</button>`)}</form>`;
}

function outcome(group: FindingGroupView): string {
  const issue = group.filedIssue ?? "an issue";
  if (group.status === "filed") return `Filed as ${issue}`;
  if (group.status === "added") return `Added to ${issue}`;
  return group.status === "dismissed" ? "Dismissed" : "";
}

function groupActions(group: FindingGroupView, busy: boolean): string {
  const id = esc(group.id);
  const disabled = busy ? " disabled" : "";
  const file =
    !group.action || group.action === "file"
      ? `<button class="btn primary" type="button" data-group-action="file" data-group-id="${id}"${disabled}>Save as follow-up</button>`
      : "";
  const add =
    group.suggestedIssue && (!group.action || group.action === "add")
      ? `<button class="btn" type="button" data-group-action="add" data-group-id="${id}"${disabled}>Add to ${esc(group.suggestedIssue)}</button>`
      : "";
  const dismiss =
    !group.action || group.action === "dismiss"
      ? dismissForm(`data-group-dismiss="${id}"`, "Why dismiss this group?", "Dismiss group", busy)
      : "";
  return `<div class="findings-actions">${controls(file + add)}${dismiss}</div>`;
}

function groupDetail(group: FindingGroupView, local: boolean, busy: boolean): string {
  const facts: [string, string][] = [["Scope", esc(group.scope)]];
  if (group.statusReason) facts.push(["Reason", esc(group.statusReason)]);
  const lines = group.findings
    .map(
      (finding) =>
        `<li>${severityLabel(finding.severity)}<a class="findings-mono" href="?status=all#finding-${finding.id}" data-group-finding="${finding.id}">${esc(findingPlace(finding))}</a><span>${esc(finding.text)}</span></li>`,
    )
    .join("");
  return `<p class="findings-full">${esc(group.summary)}</p>${findingsFacts(facts)}<ul class="findings-members" aria-label="Findings in this group">${lines}</ul>${local && group.status === "open" ? groupActions(group, busy) : ""}`;
}

export function groupingRun(data: FindingGroupsResponse): string {
  if (!data.enabled)
    return data.canChange
      ? "Daily grouping is off. Turn it on under Change."
      : "Daily grouping is off. A workspace admin can turn it on.";
  const run = data.lastRun;
  if (!run) return "No grouping run yet. Daily grouping needs background helpers.";
  const when = `${utcDate(run.startedAt)} UTC`;
  if (run.status === "failed")
    return `The run on ${when} failed. ${data.canChange ? "Check" : "An admin can check"} Workspace › Background helpers. The next run is tomorrow.`;
  if (run.finishedAt === null) return `Grouping has been running since ${when}.`;
  if (run.skipReason) return `Last run ${when}. Skipped: ${run.skipReason}`;
  const seconds = ((run.finishedAt - run.startedAt) / 1000).toFixed(1);
  const tokens =
    run.tokens === null ? "" : ` and used ${run.tokens.toLocaleString("en-US")} tokens`;
  return `Last run ${when} found ${run.groupCount} group${run.groupCount === 1 ? "" : "s"}, took ${seconds} s${tokens}.`;
}

export function renderFindingGroups(
  data: FindingGroupsResponse | null,
  {
    local,
    busy,
    now = Date.now(),
    open = null,
  }: { local: boolean; busy: boolean; now?: number } & Partial<FindingsPosition>,
): string {
  if (!data) return plain('<p class="findings-empty" role="status">Loading groups…</p>');
  if (!data.groups.length)
    return plain(
      '<p class="findings-empty" role="status">No groups yet. New or changed findings will be grouped on the next daily run.</p>',
    );
  const rows = data.groups.map((group) => ({
    key: `group-${group.id}`,
    severity: FINDING_SEVERITIES.find((s) => group.findings.some((f) => f.severity === s)) ?? "",
    title: group.title,
    location: group.repository,
    outcome: outcome(group),
    repository: group.repository,
    reference: String(group.findings.length),
    age: compactAge(group.createdAt, now),
    detail: () => groupDetail(group, local && data.canChange, busy),
  }));
  return findingsList(rows, open, true);
}

export async function findingGroupsRequest(
  engine: string,
  action?: FindingGroupAction,
  csrf?: string,
): Promise<FindingGroupsResponse | { ok?: boolean; queued?: boolean }> {
  const response = await fetch(
    new URL(FINDING_GROUPS_API_PATH, engine),
    action
      ? {
          method: "POST",
          cache: "no-store",
          headers: { "content-type": "application/json", "x-paws-csrf": csrf ?? "" },
          body: JSON.stringify(action),
        }
      : { cache: "no-store" },
  );
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? `Request failed (${response.status}).`);
  return data;
}
