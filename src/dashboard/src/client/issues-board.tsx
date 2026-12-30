import { BacklogRow, useBacklog, backlogEntries, matchesBacklog } from "./backlog";
import { Kanban, useIssueScope } from "./kanban";
import type { OverviewIssue, OverviewResponse, SetupResponse } from "../contract";
import { needsYou, statusDetail, finishedAt, overviewRow, DONE_STATES } from "./overview-view";
import { Search, Plus } from "lucide-react";
import { NEW_WORK_PANEL } from "./work-panel";
import type { OverviewTools } from "./overview-rail";
import type { createNewWork } from "./new-work";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { renderSetupChecklist } from "./setup-checklist";
import { renderIntakeAlerts } from "./intake";
import { renderPushOutages } from "./push-outage";
import { workspaceReader } from "./workspace-identity";
type BoardTools = Omit<OverviewTools, "newWork" | "control"> & {
  newWork: ReturnType<typeof createNewWork>;
  control:
    | ((
        action: "pause" | "resume" | "restart_failed",
        item: string,
        version: number,
      ) => Promise<boolean>)
    | undefined;
  search: string;
  update: (value: string) => void;
  summary: (shown: number, needs: number) => void;
};

export function viewBoard(
  overview: OverviewResponse,
  setup: SetupResponse | null | undefined,
  markup: (html: string) => ReactNode,
  selection: string | undefined,
  tools: BoardTools,
) {
  const warnings = `${renderSetupChecklist(setup)}${renderPushOutages(overview)}${renderIntakeAlerts(overview)}`;
  return (
    <div className="overview-home">
      <h1 className="sr-only">Issues</h1>
      {warnings && <div className="overview-warnings">{markup(warnings)}</div>}
      <OverviewWork
        key={workspaceReader()}
        overview={overview}
        selection={selection}
        tools={tools}
      />
    </div>
  );
}

function OverviewWork({
  overview,
  selection,
  tools,
}: {
  overview: OverviewResponse;
  selection: string | undefined;
  tools: BoardTools;
}) {
  const [pending, setPending] = useState("");
  const [notice, notify] = useState("");
  const [focused, focus] = useState("");
  async function control(item: OverviewIssue) {
    if (!tools?.control || !item.workItemId || item.version === undefined || pending) return;
    setPending(item.id);
    notify("");
    try {
      const retry = item.workState === "failed";
      const queued = await tools.control(
        retry ? "restart_failed" : "resume",
        item.workItemId,
        item.version,
      );
      notify(
        queued
          ? `${retry ? "Retry" : "Resume"} requested for ${item.id}.`
          : retry
            ? `${item.id} queued for retry.`
            : `${item.id} resumed.`,
      );
    } catch (error) {
      notify(error instanceof Error ? error.message : "Could not restart the item. Try again.");
    } finally {
      setPending("");
    }
  }

  const display = useBacklog();
  const backlog = backlogEntries(display.visible ? tools?.newWork : undefined);
  const scope = useIssueScope(overview, backlog, tools.search, tools.update);
  const { repo, query, search } = scope;

  const input = useRef<HTMLInputElement>(null);
  const focusSearch = tools?.focusSearch;
  useEffect(() => focusSearch?.(input.current), [focusSearch]);
  const needs = needsYou(overview);
  const items = new Map(overview.issues.map((item) => [item.id, item]));
  const open = overview.issues.filter((item) => !needs.has(item.id));
  const merge = overview.issues.filter((item) => item.state === "merge_queue");
  const queued = open.filter((item) => item.state === "queued");
  const flight = open.filter(
    (item) => item.state === "planning" || item.state === "running" || item.state === "verifying",
  );
  const finished = open
    .filter((item) => DONE_STATES.includes(item.state))
    .sort((left, right) => finishedAt(right).localeCompare(finishedAt(left)));
  const attentionIds = [...needs.keys()].filter((id) => items.get(id)?.state !== "merge_queue");
  const term = query.trim().toLowerCase();

  function matches(id: string) {
    if (scope.project && (items.get(id)?.project?.id ?? "none") !== scope.project) return false;
    if (backlog.has(id)) return matchesBacklog(backlog.get(id)!, repo, term);
    const item = items.get(id);
    if (repo && item?.repository !== repo) return false;
    if (!term) return true;
    const need = needs.get(id);
    return [
      id,
      item?.title,
      item?.project?.name,
      item?.repository,
      item?.currentPhase?.text,
      need?.title,
      need?.reason,
      need?.searchDetail,
      item && statusDetail(item),
    ]
      .join(" ")
      .toLowerCase()
      .includes(term);
  }
  const groups = (
    [
      ...(display.visible ? [["backlog", "Backlog", [...backlog.keys()]] as const] : []),
      ["attention", "Needs you", attentionIds],
      ["flight", "In flight", flight.map((item) => item.id)],
      ["merge", "Merge queue", merge.map((item) => item.id)],
      ["queued", "Queued", queued.map((item) => item.id)],
      ["merged", "Finished", finished.map((item) => item.id)],
    ] as const
  ).map(([id, name, rows]) => ({ id, name, rows: rows.filter(matches) }));
  const total = groups.reduce((sum, g) => sum + g.rows.length, 0);
  const empty = !backlog.size && !overview.issues.length && !overview.questions.length;
  return (
    <>
      <div className="overview-filters" data-layout="board">
        <div className="board-scope">
          {scope.controls}
          <span className="kb-total" role="status">
            {total} {total === 1 ? "issue" : "issues"}
          </span>
        </div>
        <div className="ds-filters">
          {" "}
          <label className="ds-filter-field">
            <Search aria-hidden="true" size={14} />
            <input
              type="search"
              placeholder="Search work…"
              aria-label="Search work"
              value={query}
              ref={input}
              onChange={(event) => {
                if ("value" in event.target) search(String(event.target.value));
              }}
            />
          </label>
          {display.display}
        </div>
        <div className="line overview-actions">
          <button
            type="button"
            className="btn work-panel-open start-button"
            popoverTarget="issue-start-panel"
            data-panel-open="issue-start-panel"
            hidden
          >
            Start from an issue
          </button>
          <button
            type="button"
            className="btn primary work-panel-open"
            popoverTarget={NEW_WORK_PANEL}
            data-panel-open={NEW_WORK_PANEL}
            aria-keyshortcuts="c"
            hidden
          >
            <Plus size={14} />
            New work
          </button>
        </div>
      </div>
      {notice && (
        <div className="overview-notice" role="status">
          {notice}
          <button type="button" onClick={() => notify("")}>
            Dismiss
          </button>
        </div>
      )}

      <Kanban
        overview={overview}
        groups={groups}
        empty={empty}
        byProject={scope.byProject}
        summary={tools.summary}
        selected={focused || selection}
        reset={() => {
          scope.clear();
          focus("");
        }}
        control={tools?.control}
        renderRow={(key, isSelected, resume, pendingControl) => {
          if (backlog.has(key))
            return (
              <BacklogRow
                entry={backlog.get(key)!}
                work={tools.newWork}
                selected={isSelected}
                focus={focus}
              />
            );
          const hint = needs.get(key);
          const need =
            !resume && hint?.action === "Resume" ? { ...hint, action: "Review issue" } : hint;
          return overviewRow(
            key,
            items.get(key),
            need,
            isSelected,
            overview.generatedAt,
            focus,
            resume ?? (tools?.control ? control : undefined),
            pendingControl || pending,
          );
        }}
      />
    </>
  );
}
