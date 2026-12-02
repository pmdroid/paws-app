import type { ItemState, OverviewIssue, OverviewQuestion, OverviewResponse } from "../contract";
import { doingLabel } from "./doing";
import { esc, itemLabel, queueLine, waitReason } from "./format";
import { renderHealthAlerts, type HealthAlert } from "./health-alerts";
import { renderIntake } from "./intake";
import { LINK_ASK_ACTIONS, LINK_ASK_ANCHORS } from "./link-ask";
import { renderPushOutages } from "./push-outage";
import { routeHref } from "./route";
import { renderSetupChecklist } from "./setup-checklist";
import { itemAgeLine, mergedTimesSection } from "./state-times";
import { gridRow, groupHeader, statusGlyph, toolbar } from "./ui/design-markup";

const GROUPS = [
  { id: "attention", name: "Needs you", state: "awaiting_input", tally: "need you" },
  { id: "flight", name: "In flight", state: "running", tally: "in flight" },
  { id: "merge", name: "Merge queue", state: "merge_queue", tally: "waiting to merge" },
  { id: "queued", name: "Queued", state: "queued", tally: "queued" },
  { id: "merged", name: "Recently merged", state: "merged", tally: "" },
] as const;

type GroupId = (typeof GROUPS)[number]["id"];

interface Row {
  id: string;
  title: string;
  state: ItemState;
  detail: string;
  since?: string | null;
  activeMs?: number;
  ageDetail?: string | null;
  href?: string;
  action?: { href: string; label: string; description: string };
}

function issueHref(id: string) {
  return routeHref({ view: "issues", id });
}

function questionAction(question: OverviewQuestion): NonNullable<Row["action"]> {
  const ask = question.linkAsk;
  const description = ask ? LINK_ASK_ACTIONS[ask.kind] : "Answer question";
  return {
    description,
    label: description.startsWith("Answer") ? "Answer" : "Review",
    href: ask
      ? `${issueHref(question.itemId)}#${LINK_ASK_ANCHORS[ask.kind]}`
      : routeHref({ view: "questions", id: question.id }),
  };
}

function questionDetail(question: OverviewQuestion): string {
  return question.linkAsk?.detail || question.linkAsk?.title || question.title;
}

function attentionDetail(item: OverviewIssue): string | null {
  const verdict = item.verdict;
  const blocker = verdict?.failingCheck;
  if (item.state === "awaiting_input" || item.state === "needs_human") {
    if (verdict?.decision === "exhausted" || verdict?.decision === "blocked") {
      const label = verdict.decision === "blocked" ? "Closeout blocked" : "Closeout exhausted";
      return [
        verdict.attempt && verdict.maxAttempts
          ? `${label} ${verdict.attempt}/${verdict.maxAttempts}`
          : label,
        blocker,
      ]
        .filter(Boolean)
        .join(" · ");
    }
    if (item.doing?.question) return item.doing.question;
    if (item.blockers.length) return `Blocked by ${item.blockers.join(", ")}`;
    return item.state === "needs_human"
      ? "Work stopped and needs a person"
      : "Waiting for your input";
  }
  if (item.run?.state === "paused")
    return (item.doing?.kind === "paused" && doingLabel(item)) || "This issue is paused.";
  if (item.run?.state === "awaiting_input") return item.doing?.question || "Waiting for your input";
  return null;
}

function statusDetail(item: OverviewIssue): string {
  const pr = item.pr ? `#${item.pr.number}` : "";
  if (item.state === "merged") return pr ? `Merged ${pr}` : "Merged";
  if (item.state === "merge_queue") {
    const ahead = item.mergeQueue?.ahead;
    const detail = ahead ? `behind ${ahead}` : (item.mergeDetail ?? "Waiting to merge");
    return [pr, detail].filter(Boolean).join(" · ");
  }
  if (item.doing?.stalled)
    return `Stalled: ${doingLabel(item) ?? "no live work and no change for 30 min"}`;
  if (item.state === "verifying" && item.verdict?.attempt && item.verdict.maxAttempts)
    return `Closeout round ${item.verdict.attempt} of ${item.verdict.maxAttempts}`;
  if (item.queue && item.state === "queued" && !item.held && !item.blockers.length)
    return queueLine(item.queue);
  return waitReason(item) ?? doingLabel(item) ?? itemLabel(item.state);
}

function mergedAt(item: OverviewIssue): string {
  return (
    item.timeline?.findLast((event) => event.to === "merged")?.at ?? item.stateTimes?.until ?? ""
  );
}

export function overviewGroups(overview: OverviewResponse) {
  const groups: Record<GroupId, Row[]> = {
    attention: [],
    flight: [],
    merge: [],
    queued: [],
    merged: [],
  };
  const questions = new Map<string, OverviewQuestion>();
  for (const question of overview.questions)
    if (!questions.has(question.itemId)) questions.set(question.itemId, question);
  for (const item of overview.issues) {
    const question = questions.get(item.id);
    questions.delete(item.id);
    const row: Row = {
      id: item.id,
      title: item.title,
      state: item.state,
      detail: statusDetail(item),
      since: item.doing?.since ?? item.stateTimes?.since,
      ageDetail: itemAgeLine(item),
      ...(item.state === "running" && item.activeMs !== undefined
        ? { activeMs: item.activeMs }
        : {}),
    };
    if (question) {
      row.action = questionAction(question);
      row.detail = questionDetail(question);
      row.since = question.askedAt ?? row.since;
      delete row.activeMs;
    }
    if (item.state === "merge_queue") groups.merge.push(row);
    else if (question) groups.attention.push(row);
    else if (item.state === "merged") groups.merged.push({ ...row, since: mergedAt(item) });
    else if (item.state !== "completed" && item.state !== "stopped") {
      const detail = attentionDetail(item);
      if (detail) {
        groups.attention.push({
          ...row,
          detail,
          action: { href: issueHref(item.id), label: "Review", description: "Review issue" },
        });
      } else if (item.state === "queued") groups.queued.push(row);
      else groups.flight.push(row);
    }
  }
  for (const question of questions.values()) {
    const action = questionAction(question);
    groups.attention.push({
      id: question.itemId,
      title: question.title,
      state: "awaiting_input",
      detail: questionDetail(question),
      since: question.askedAt,
      href: action.href,
      action,
    });
  }
  groups.merged.sort((left, right) => (right.since ?? "").localeCompare(left.since ?? ""));
  groups.merged = groups.merged.slice(0, 5);
  return groups;
}

function ageLabel(row: Row, now: string): string {
  const ms = row.activeMs ?? Date.parse(now) - Date.parse(row.since ?? "");
  if (!Number.isFinite(ms)) return "";
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  if (minutes >= 1440) return `${Math.floor(minutes / 1440)}d`;
  const hours = `${Math.floor(minutes / 60)}h`;
  return minutes % 60 ? `${hours} ${minutes % 60}m` : hours;
}

function renderRow(row: Row, selected: boolean, attention: boolean, now: string): string {
  const id = esc(row.id);
  const href = esc(row.href ?? issueHref(row.id));
  const age = ageLabel(row, now);
  const action = row.action;
  const ageDetail = row.ageDetail ?? (row.activeMs === undefined ? "" : `${age} active`);
  return gridRow(
    { selected, className: "overview-grid" },
    `${statusGlyph({ state: row.state, glyphOnly: true })}
    <a class="overview-id" data-overview-open="${id}" href="${href}" title="${id}">${id}</a>
    <a class="overview-title" href="${href}" tabindex="-1" title="${esc(row.title)}">${esc(row.title)}</a>
    <span class="overview-detail${attention ? " overview-wait" : ""}" title="${esc(row.detail)}">${esc(row.detail)}</span>
    <span class="overview-action">${action ? `<a href="${esc(action.href)}" aria-label="${esc(`${action.description}: ${row.id}`)}"${action.label === "Answer" ? " data-overview-answer" : ""}>${action.label}</a>` : ""}</span>
    <span class="overview-age"${ageDetail ? ` title="${esc(ageDetail)}"` : ""}>${age}</span>`,
  );
}

export function viewOverview(
  overview: OverviewResponse,
  alerts?: readonly HealthAlert[],
  selection?: string,
): string {
  const groups = overviewGroups(overview);
  const rows = GROUPS.flatMap(({ id }) => groups[id]);
  const selected = rows.find((row) => row.id === selection) ?? rows[0];
  const summary = GROUPS.filter(({ tally }) => tally)
    .map(
      ({ id, tally }) =>
        `<span class="${id === "attention" ? "overview-wait" : ""}"><b data-overview-count="${id}">${groups[id].length}</b> ${tally}</span>`,
    )
    .join("");
  const heading = toolbar(
    "Overview",
    "",
    `<a class="overview-all" href="${routeHref({ view: "issues", id: null })}">All issues</a>`,
    `<div class="overview-tally">${summary}</div>`,
  );
  const warnings = `${renderHealthAlerts(alerts, overview.generatedAt)}${renderSetupChecklist(overview.setup)}${renderPushOutages(overview)}`;
  const empty =
    !overview.issues.length && !overview.questions.length
      ? '<div class="empty">No issues yet. Delegate an issue to Paws in Linear.<p class="muted">Questions, the merge queue and findings fill as work moves through Paws.</p></div>'
      : "";
  return `<div class="overview-home">${heading}${warnings}${empty}
    ${GROUPS.map(
      ({ id, name, state }) =>
        `<section aria-labelledby="${id}-heading">${groupHeader({ state, name, count: groups[id].length, id: `${id}-heading` })}
      ${groups[id].map((row) => renderRow(row, row === selected, id === "attention", overview.generatedAt)).join("")}</section>`,
    ).join("")}
    ${renderIntake(overview)}${mergedTimesSection(overview.mergedTimes ?? undefined)}</div>`;
}
