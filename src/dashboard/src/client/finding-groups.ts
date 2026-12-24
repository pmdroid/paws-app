import {
  FINDING_GROUPS_API_PATH,
  type FindingGroupsResponse,
  type FindingGroupAction,
  type FindingGroupView,
} from "../finding-groups";
import { DISMISS_REASON_LIMIT, FINDING_SEVERITIES } from "../findings";
import { esc } from "./format";
import { gridRow } from "./ui/design-markup";

/** Markup that is already in the design system's classes, so the theme leaves it alone. */
export function plain(html: string): string {
  return `<div data-design-primitive="">${html}</div>`;
}

/** Back to themed controls inside `plain` markup. */
export function controls(html: string): string {
  return `<div class="ds-markup-slot">${html}</div>`;
}

/** "2d", "5h" or "12m". */
export function compactAge(since: number, now: number): string {
  if (!Number.isFinite(since)) return "—";
  const minutes = Math.max(0, Math.floor((now - since) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  return minutes < 1440 ? `${Math.floor(minutes / 60)}h` : `${Math.floor(minutes / 1440)}d`;
}

/** "2026-10-28 09:30": findings span days, so the date shows with the time. */
export function utcDate(at: string | number): string {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString().slice(0, 16).replace("T", " ");
}

export function findingPlace(finding: { path: string; lines: string }): string {
  return finding.lines ? `${finding.path}:${finding.lines}` : finding.path;
}

export function severityLabel(severity: string): string {
  return `<span class="findings-severity" data-severity="${esc(severity)}">${esc(severity)}</span>`;
}

export function findingsColumns(labels: readonly string[]): string {
  return gridRow(
    { className: "findings-columns", columnHead: true, role: "row" },
    plain(labels.map((label) => `<span role="columnheader">${label}</span>`).join("")),
  );
}

export type FindingsRow = {
  key: string;
  attributes?: string;
  severity: string;
  title: string;
  mono: boolean;
  text: string;
  /** What became of it, when it is no longer open. */
  outcome: string;
  repository: string;
  count: number;
  age: string;
  detail: () => string;
};

/** Which row is open and which one the keyboard is on. */
export type FindingsPosition = { open: string | null; selected: string | null };

/** One 32px row, with its detail below it while it is open. */
export function findingsRow(row: FindingsRow, at: FindingsPosition): string {
  const open = at.open === row.key;
  const cells = `<span role="cell">${severityLabel(row.severity)}</span>
    <span role="cell" class="findings-title${row.mono ? " findings-mono" : ""}"><button type="button" data-findings-open="${esc(row.key)}" aria-expanded="${open}" title="${esc(row.title)}">${esc(row.title)}</button></span>
    <span role="cell" class="findings-summary"><span>${esc(row.text)}</span>${row.outcome ? `<span class="findings-outcome">${esc(row.outcome)}</span>` : ""}</span>
    <span role="cell" class="findings-meta">${esc(row.repository)}</span>
    <span role="cell" class="findings-meta findings-count">${row.count}</span>
    <span role="cell" class="findings-meta findings-age">${row.age}</span>`;
  const detail = open
    ? plain(`<div role="row" class="findings-detail"><div role="cell">${row.detail()}</div></div>`)
    : "";
  return `<div role="rowgroup" class="findings-item" id="${esc(row.key)}"${row.attributes ?? ""}>${gridRow(
    { className: "findings-columns", role: "row", selected: at.selected === row.key },
    plain(cells),
  )}${detail}</div>`;
}

export function findingsFacts(facts: readonly (readonly [string, string])[]): string {
  return `<dl class="findings-facts">${facts.map(([name, value]) => `<dt>${name}</dt><dd>${value}</dd>`).join("")}</dl>`;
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
      ? `<button class="btn primary" type="button" data-group-action="file" data-group-id="${id}"${disabled}>File as one issue</button>`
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

/** The last grouping run in a sentence, for the bar above the groups. */
export function groupingRun(data: FindingGroupsResponse): string {
  if (!data.enabled)
    return data.canChange
      ? "Daily grouping is off. Turn it on under Change."
      : "Daily grouping is off. A workspace admin can turn it on.";
  const run = data.lastRun;
  if (!run) return "No grouping run yet. Daily grouping requires a workspace helper key.";
  const when = `${utcDate(run.startedAt)} UTC`;
  if (run.status === "failed")
    return `The run on ${when} failed. Check the workspace helper key and try again tomorrow.`;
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
    selected = null,
  }: { local: boolean; busy: boolean; now?: number } & Partial<FindingsPosition>,
): string {
  if (!data) return plain('<p class="findings-empty" role="status">Loading groups…</p>');
  if (!data.groups.length)
    return plain(
      '<p class="findings-empty" role="status">No groups yet. New or changed findings will be grouped on the next daily run.</p>',
    );
  const rows = data.groups.map((group) =>
    findingsRow(
      {
        key: `group-${group.id}`,
        severity:
          FINDING_SEVERITIES.find((s) => group.findings.some((f) => f.severity === s)) ?? "",
        title: group.title,
        mono: false,
        text: group.summary,
        outcome: outcome(group),
        repository: group.repository,
        count: group.findings.length,
        age: compactAge(group.createdAt, now),
        detail: () => groupDetail(group, local, busy),
      },
      { open, selected },
    ),
  );
  return `<div role="table" aria-label="Finding groups">${findingsColumns(["Sev", "Group", "Suggested fix", "Repository", "Findings", "Age"])}${rows.join("")}</div>${plain('<p class="findings-note">Groups suggest a shared fix. Filing an issue or adding a comment happens only when you choose an action.</p>')}`;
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
