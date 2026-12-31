import { Clock3 } from "lucide-react";
import type { OverviewIssue, OverviewResponse } from "../contract";
import { ago } from "./format";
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
export function workContext(item: {
  repository?: string | null;
  project?: OverviewIssue["project"];
}) {
  return item.repository || item.project?.name || "";
}

export function OverviewRail({ overview }: { overview: OverviewResponse }) {
  const activity = (state: string) => {
    switch (state) {
      case "running":
        return "started work";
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
      return last ? [{ id: item.id, at: last.at, label: activity(last.to) }] : [];
    })
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, 3);
  if (!events.length) return null;
  return (
    <aside className="overview-rail" aria-label="Workspace activity">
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
    </aside>
  );
}
