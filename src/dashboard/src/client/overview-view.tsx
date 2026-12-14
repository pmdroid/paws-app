import type { OverviewIssue, OverviewResponse, SetupResponse } from "../contract";
import type { StatusCurrentPhase } from "../contract";
import { phaseFullTime, phaseLine, phaseTiming } from "./current-phase";
import { doingLabel } from "./doing";
import { itemLabel, queueLine, waitReason } from "./format";
import { renderIntakeAlerts } from "./intake";
import { LINK_ASK_ACTIONS, LINK_ASK_ANCHORS } from "./link-ask";
import { renderPushOutages } from "./push-outage";
import { pageHeading } from "./render-model";
import { routeHref } from "./route";
import { renderSetupChecklist } from "./setup-checklist";
import { hoursLabel, itemAgeLine, mergedTimesSection } from "./state-times";
import type { ReactNode } from "react";
import { GridRow, GroupHeader, StatusGlyph, Toolbar } from "./ui/design";

type NeedsYou = {
  itemId: string;
  title: string;
  reason: string;
  action: string;
  href: string;
};

function needsYou(overview: OverviewResponse): Map<string, NeedsYou> {
  const attention = overview.issues.flatMap((item): NeedsYou[] => {
    const run = item.run;
    const question = overview.questions.find((entry) => entry.itemId === item.id);
    if (question?.linkAsk)
      return [
        {
          itemId: item.id,
          title: item.title,
          reason: question.linkAsk.detail || question.linkAsk.title,
          action: LINK_ASK_ACTIONS[question.linkAsk.kind],
          href: `${routeHref({ view: "issues", id: item.id })}#${LINK_ASK_ANCHORS[question.linkAsk.kind]}`,
        },
      ];
    if (question)
      return [
        {
          itemId: item.id,
          title: item.title,
          reason: question.title,
          action: "Answer question",
          href: routeHref({ view: "questions", id: question.id }),
        },
      ];
    const href = routeHref({ view: "issues", id: item.id });
    if (item.workState === "paused")
      return [
        {
          itemId: item.id,
          title: item.title,
          reason: "Paused",
          action: "Resume",
          href: `${href}#execution-controls`,
        },
      ];
    if (item.workState === "failed") {
      const error = item.timeline
        ?.findLast((event) => event.to === "failed" && event.from !== "failed")
        ?.reason?.trim()
        .split(/[\r\n]/, 1)[0]
        ?.trim();
      return [
        {
          itemId: item.id,
          title: item.title,
          reason: error ? `Failed: ${error}` : "Failed",
          action: "Retry",
          href,
        },
      ];
    }
    if (DONE_STATES.includes(item.state)) return [];
    const stopped = item.state === "awaiting_input" || item.state === "needs_human";
    const verdict = stopped ? item.verdict : null;
    const blocker =
      item.doing?.question ||
      (item.blockers.length ? `Blocked by ${item.blockers.join(", ")}` : null);
    const reason =
      verdict?.decision === "exhausted"
        ? ["Closeout exhausted", verdict.failingCheck].filter(Boolean).join(" · ")
        : verdict?.decision === "blocked"
          ? ["Closeout blocked", verdict.failingCheck || blocker].filter(Boolean).join(" · ")
          : stopped || run?.state === "awaiting_input"
            ? blocker ||
              (item.state === "needs_human"
                ? "Work stopped and needs a person"
                : "Waiting for your input")
            : run?.state === "paused"
              ? "This issue is paused."
              : null;
    return reason
      ? [
          {
            itemId: item.id,
            title: item.title,
            reason,
            action: "Review issue",
            href,
          },
        ]
      : [];
  });
  const needs = new Map(attention.map((entry) => [entry.itemId, entry]));
  const visible = new Set(overview.issues.map((item) => item.id));
  for (const question of overview.questions) {
    if (visible.has(question.itemId) || needs.has(question.itemId)) continue;
    needs.set(question.itemId, {
      itemId: question.itemId,
      title: question.title,
      reason: question.linkAsk?.detail || question.title,
      action: question.linkAsk ? LINK_ASK_ACTIONS[question.linkAsk.kind] : "Answer question",
      href: question.linkAsk
        ? `${routeHref({ view: "issues", id: question.itemId })}#${LINK_ASK_ANCHORS[question.linkAsk.kind]}`
        : routeHref({ view: "questions", id: question.id }),
    });
  }
  return needs;
}

const DONE_STATES: readonly string[] = ["merged", "completed", "stopped"];
function statusDetail(item: OverviewIssue): string {
  const pr = item.pr ? `#${item.pr.number}` : "";
  if (item.state === "merged") return pr ? `Merged ${pr}` : "Merged";
  if (item.state === "merge_queue") {
    if (item.mergePhase === "ci")
      return item.ciWait
        ? `Waiting for CI · ${item.ciWait.passed} of ${item.ciWait.total} checks`
        : "Waiting for CI";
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

export function viewOverview(
  overview: OverviewResponse,
  setup: SetupResponse | null | undefined,
  markup: (html: string) => ReactNode,
  selection?: string,
) {
  const warnings = `${renderSetupChecklist(setup)}${renderPushOutages(overview)}${renderIntakeAlerts(overview)}`;
  const stats = mergedTimesSection(overview.mergedTimes ?? undefined);
  if (!overview.issues.length && !overview.questions.length)
    return (
      <div className="mx-6">
        {markup(pageHeading("overview") + warnings)}
        {markup(
          `<div class="empty">${EMPTY_ISSUES}<p class="muted">${EMPTY_PAGES}</p></div>${stats}`,
        )}
      </div>
    );
  const needs = needsYou(overview);
  const items = new Map(overview.issues.map((item) => [item.id, item]));
  const open = overview.issues.filter((item) => !needs.has(item.id));
  const merge = overview.issues.filter((item) => item.state === "merge_queue");
  const waitingForCi = merge.filter((item) => item.mergePhase === "ci").length;
  const queued = open.filter((item) => item.state === "queued");
  const flight = open.filter((item) => item.state === "running" || item.state === "verifying");
  const merged = overview.issues
    .filter((item) => item.state === "merged" && !needs.has(item.id))
    .sort((left, right) => mergedAt(right).localeCompare(mergedAt(left)))
    .slice(0, 5);
  const attentionIds = [...needs.keys()].filter((id) => items.get(id)?.state !== "merge_queue");
  const groups = [
    ["attention", "Needs you", "awaiting_input", "need you", attentionIds],
    ["flight", "In flight", "running", "in flight", flight.map((item) => item.id)],
    ["merge", "Merge queue", "merge_queue", "waiting to merge", merge.map((item) => item.id)],
    ["queued", "Queued", "queued", "queued", queued.map((item) => item.id)],
    ["merged", "Recently merged", "merged", "", merged.map((item) => item.id)],
  ] as const;
  const ids = groups.flatMap((group) => group[4]);
  const selected = selection && ids.includes(selection) ? selection : ids[0];
  return (
    <div className="overview-home">
      <Toolbar
        title="Overview"
        filters={
          <a className="overview-all font-semibold" href={routeHref({ view: "issues", id: null })}>
            All issues
          </a>
        }
        summary={
          <div className="overview-tally">
            {groups
              .filter((group) => group[3])
              .map(([id, , , tally, rows]) => (
                <span key={id}>
                  {id === "merge" && (
                    <>
                      <b>{waitingForCi}</b> waiting for CI ·{" "}
                    </>
                  )}
                  <b data-overview-count={id}>
                    {id === "merge" ? rows.length - waitingForCi : rows.length}
                  </b>{" "}
                  {tally}
                </span>
              ))}
          </div>
        }
      />
      <div className="mx-6">{markup(warnings)}</div>
      {groups.map(([id, name, state, , rows]) => (
        <section key={id} aria-labelledby={`${id}-heading`}>
          <GroupHeader id={`${id}-heading`} name={name} state={state} count={rows.length} />
          {rows.map((key) =>
            overviewRow(
              key,
              items.get(key),
              needs.get(key),
              key === selected,
              overview.generatedAt,
            ),
          )}
        </section>
      ))}
      {markup(stats)}
    </div>
  );
}

function overviewRow(
  id: string,
  item: OverviewIssue | undefined,
  need: NeedsYou | undefined,
  selected: boolean,
  now: string,
) {
  const href = item ? routeHref({ view: "issues", id }) : need!.href;
  const title = item?.title ?? need!.title;
  const phase = item?.currentPhase;
  const detail = phase ? phaseLine(phase, now) : (need?.reason ?? statusDetail(item!));
  const since =
    item?.state === "merged" ? mergedAt(item) : (item?.doing?.since ?? item?.stateTimes?.since);
  const active = !need && item?.state === "running" ? item.activeMs : undefined;
  const ms = active ?? Date.parse(now) - Date.parse(since ?? "");
  const age = Number.isFinite(ms)
    ? hoursLabel(Math.max(0, ms)).replace(/ min/g, "m").replace(/ h/g, "h")
    : "";
  const ageDetail = item ? itemAgeLine(item) : null;
  const answer = need?.action === "Answer question";
  const action = answer
    ? "Answer"
    : need?.action === "Resume" || need?.action === "Retry"
      ? need.action
      : "Review";
  return (
    <GridRow key={id} selected={selected} className="overview-grid">
      {item?.mergePhase === "ci" && item.state === "merge_queue" ? (
        <span className="issue-ci-status">
          <StatusGlyph state="verifying" label="Waiting for CI" glyphOnly />
        </span>
      ) : (
        <StatusGlyph state={item?.state ?? "awaiting_input"} glyphOnly />
      )}
      <a className="overview-id" data-overview-open={id} href={href}>
        {id}
      </a>
      <a className="overview-title" href={href} tabIndex={-1} title={title}>
        {title}
      </a>
      <span
        className={`overview-detail${phase ? " phase-cell" : ""}${need ? " overview-wait" : ""}`}
        title={detail}
      >
        {phase ? <PhaseCell phase={phase} generatedAt={now} /> : detail}
      </span>
      <span className="overview-action">
        {need && (
          <a
            className="font-semibold"
            href={need.href}
            aria-label={`${need.action}: ${id}`}
            data-overview-answer={answer ? "" : undefined}
          >
            {action}
          </a>
        )}
      </span>
      <span className="overview-age" title={ageDetail ?? ""}>
        {age}
      </span>
    </GridRow>
  );
}

const EMPTY_PAGES = "Questions, the merge queue and findings fill as work moves through Paws.";
export const EMPTY_ISSUES = "No issues yet. Delegate an issue to Paws in Linear.";

function PhaseCell({ phase, generatedAt }: { phase: StatusCurrentPhase; generatedAt: string }) {
  const { start, elapsed, lastUpdate } = phaseTiming(phase, generatedAt);
  return (
    <>
      <span className="phase-text">{phase.text}</span>
      <span className="phase-time">
        {phase.since === null ? (
          start
        ) : (
          <time dateTime={phase.since} title={phaseFullTime(phase.since)}>
            {start}
          </time>
        )}
        {elapsed && ` · ${elapsed}`}
        {lastUpdate && phase.lastSignalAt && (
          <>
            {" · "}
            <time dateTime={phase.lastSignalAt} title={phaseFullTime(phase.lastSignalAt)}>
              {lastUpdate}
            </time>
          </>
        )}
      </span>
    </>
  );
}
