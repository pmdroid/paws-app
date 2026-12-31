import { ChevronRight, Clock3, Play } from "lucide-react";
import type { OverviewIssue, OverviewResponse, StatusItemFlow } from "../contract";
import { ago } from "./format";
import { flowHref, waitText } from "./issue-flow";
import { NEW_WORK_PANEL } from "./work-panel";
import { routeHref } from "./route";
import { stateName } from "./state-times";

export type RunnerPresence = {
  online: number;
  total: number;
  rows?: Array<{
    id: string;
    name: string;
    state: "Offline" | "Unhealthy" | "Paused" | "Draining" | "Available" | "Busy";
    slots?: { used: number; total: number };
    issue?: string;
  }>;
};
export type OverviewTools = {
  runners: RunnerPresence | null;
  control?: (
    action: "resume" | "restart_failed",
    workItemId: string,
    version: number,
  ) => Promise<boolean>;
  newWork: {
    saved:
      | readonly {
          itemId: string;
          key: string;
          title: string;
          repository: string | null;
          flow?: StatusItemFlow;
        }[]
      | null;
    openProposal: (itemId: string, action: "start" | "edit") => void;
  };
  focusSearch: (input: HTMLInputElement | null) => void | (() => void);
};

export function workContext(item: {
  repository?: string | null;
  project?: OverviewIssue["project"];
}) {
  return item.repository || item.project?.name || "";
}

function Capacity({ runners }: { runners: RunnerPresence }) {
  const rows = runners.rows ?? [];
  const available = rows.filter((r) => r.state === "Available" || r.state === "Busy");
  const slots = available.every((r) => r.slots);
  const used = slots
    ? available.reduce((sum, r) => sum + (r.slots?.used ?? 0), 0)
    : available.filter((r) => r.state === "Busy").length;
  const total = slots
    ? available.reduce((sum, r) => sum + (r.slots?.total ?? 0), 0)
    : available.length;
  return (
    <section>
      <header>
        <h2>
          <a href={routeHref({ view: "runners", id: null })}>Runner capacity</a>
        </h2>
        <span>
          {total
            ? `${used} of ${total} ${slots && total !== available.length ? "slots " : ""}busy`
            : `${runners.online} of ${runners.total} online`}
        </span>
      </header>
      {total > 0 &&
        (total <= 24 ? (
          <div className="overview-capacity" aria-hidden="true">
            {Array.from({ length: total }, (_, index) => (
              <i key={index} data-on={index < used} />
            ))}
          </div>
        ) : (
          <progress aria-label="Busy runner slots" value={used} max={total} />
        ))}
      {rows.slice(0, 6).map((r) => {
        const status =
          r.issue ||
          (r.slots && r.slots.total > 1 && available.includes(r) && r.state === "Busy"
            ? `${r.slots.used}/${r.slots.total} busy`
            : r.state);
        return (
          <div key={r.id} className="overview-runner" data-state={r.state}>
            <a href={routeHref({ view: "runners", id: r.id })}>{r.name}</a>
            {r.issue ? (
              <a href={routeHref({ view: "issues", id: r.issue })}>
                {status}
                <ChevronRight size={13} />
              </a>
            ) : (
              <span>{status}</span>
            )}
          </div>
        );
      })}
      {rows.length > 6 && <a href={routeHref({ view: "runners", id: null })}>All runners</a>}
    </section>
  );
}

export function OverviewRail({
  overview,
  tools,
}: {
  overview: OverviewResponse;
  tools?: OverviewTools;
}) {
  const work = tools?.newWork;
  const activity = (state: string, runner?: string) => {
    switch (state) {
      case "running":
        return runner ? `started on ${runner}` : "started work";
      case "merge_queue":
        return "entered the merge queue";
      case "awaiting_input":
        return "needs input";
      case "verifying":
        return "started Closeout";
      case "completed":
        return "finished";
      default:
        return stateName(state);
    }
  };
  const events = overview.issues
    .flatMap((item) => {
      const last = item.timeline?.findLast(
        (event) => event.kind === "transition" && event.from !== event.to,
      );
      const runner = tools?.runners?.rows?.find((row) => row.issue === item.id)?.name;
      return last ? [{ id: item.id, at: last.at, label: activity(last.to, runner) }] : [];
    })
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, 3);
  if (!tools?.runners && !work?.saved && !events.length) return null;
  return (
    <aside className="overview-rail" aria-label="Workspace activity">
      {tools?.runners && <Capacity runners={tools.runners} />}
      {work?.saved && (
        <section>
          <header>
            <h2>Saved for later</h2>
            <span>{work.saved.length}</span>
          </header>
          {work.saved.length === 0 && <p>Save a proposal in New work to start it later.</p>}
          {work.saved.slice(0, 5).map((p) => (
            <div key={p.itemId} className="overview-proposal">
              <button type="button" onClick={() => work.openProposal(p.itemId, "edit")}>
                {p.title || p.key}
                <small>{workContext(p)}</small>
              </button>
              {p.flow ? (
                <a href={flowHref(p.flow)}>{waitText(p.flow)}</a>
              ) : (
                <button
                  type="button"
                  className="btn sm"
                  aria-label={`Start ${p.key}`}
                  onClick={() => work.openProposal(p.itemId, "start")}
                >
                  <Play size={12} />
                  Start
                </button>
              )}
            </div>
          ))}
          {work.saved.length > 5 && (
            <button type="button" popoverTarget={NEW_WORK_PANEL}>
              All saved proposals
            </button>
          )}
        </section>
      )}
      {events.length > 0 && (
        <section>
          <header>
            <h2>Recent activity</h2>
          </header>
          {events.map(({ id, label, at }) => (
            <a
              className="overview-event"
              title={ago(at, overview.generatedAt)}
              key={id}
              href={routeHref({ view: "issues", id })}
            >
              <Clock3 size={13} />
              {id} {label}
            </a>
          ))}
        </section>
      )}
    </aside>
  );
}
