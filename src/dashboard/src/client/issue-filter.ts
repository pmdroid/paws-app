import type { IssueListItem, StatusItem } from "../contract";
import { itemLabel } from "./format";

/** The value the project filter uses for issues without a Linear project. */
export const NO_PROJECT_FILTER = "none";

export type IssueStateFilter = "all" | "active" | "needs" | "done" | "ci" | "archived";

export type IssueListFilter = {
  state: IssueStateFilter;
  owner: "all" | "mine";
  project: string;
  agent?: string;
  query?: string;
};

export function issueRowMatches(
  row: {
    state: string | undefined;
    group?: string | undefined;
    project: string | undefined;
    agent?: string | undefined;
    text?: string | undefined;
    ownerId?: string | undefined;
    archived?: boolean | string | undefined;
  },
  filter: IssueListFilter,
  viewerId: string | null = null,
): boolean {
  const query = (filter.query ?? "").trim().toLowerCase();
  const archived = row.archived === true || row.archived === "true";
  return (
    (filter.state === "archived"
      ? archived
      : !archived &&
        (filter.state === "all" ||
          (filter.state === "ci" ? row.group === "ci" : row.state === filter.state))) &&
    (filter.owner === "all" || row.ownerId === viewerId) &&
    (!filter.project || row.project === filter.project) &&
    (!filter.agent || row.agent === filter.agent) &&
    (!query || (row.text ?? "").toLowerCase().includes(query))
  );
}

export function issueFilterFromSearch(
  search: string,
  savedOwner: IssueListFilter["owner"] = "all",
): Required<IssueListFilter> {
  const params = new URLSearchParams(search);
  const state = params.get("state");
  return {
    state:
      state === "active" ||
      state === "needs" ||
      state === "done" ||
      state === "ci" ||
      state === "archived"
        ? state
        : "all",
    owner: params.has("owner") ? (params.get("owner") === "mine" ? "mine" : "all") : savedOwner,
    project: params.get("project") ?? "",
    agent: params.get("agent") ?? "",
    query: params.get("q") ?? "",
  };
}

/** A URL query string carrying an Issues list filter, leaving out defaults and keeping other params. */
export function issueFilterSearch(search: string, filter: IssueListFilter): string {
  const params = new URLSearchParams(search);
  const set = (key: string, value: string) => (value ? params.set(key, value) : params.delete(key));
  set("state", filter.state === "all" ? "" : filter.state);
  set("owner", filter.owner === "mine" ? "mine" : "");
  set("project", filter.project);
  set("agent", filter.agent ?? "");
  set("q", filter.query ?? "");
  const text = params.toString();
  return text ? `?${text}` : "";
}

export const ISSUE_GROUPS = [
  ["needs", "Needs you", "awaiting_input"],
  ["flight", "In flight", "running"],
  ["closeout", "Closeout", "verifying"],
  ["ci", "Waiting for CI", "verifying"],
  ["merge", "Merge queue", "merge_queue"],
  ["queued", "Queued", "queued"],
  ["done", "Done", "merged"],
] as const;

type IssueRow = IssueListItem & Pick<StatusItem, "mergePhase">;

export function issueGroup(item: IssueRow): (typeof ISSUE_GROUPS)[number][0] {
  switch (item.state) {
    case "awaiting_input":
    case "needs_human":
      return "needs";
    case "merge_queue":
      return item.mergePhase === "ci" ? "ci" : "merge";
    case "verifying":
      return "closeout";
    case "queued":
      return "queued";
    case "merged":
    case "completed":
    case "stopped":
      return "done";
    default:
      return "flight";
  }
}

const ISSUE_BUCKET_LABELS: Record<ReturnType<typeof issueBucket>, string> = {
  active: "Active",
  queued: "Queued",
  needs: "Needs attention",
  done: "Done",
};

export function issueSearchText(item: IssueRow): string {
  return [
    item.id,
    item.title,
    item.state,
    itemLabel(item.state),
    ISSUE_BUCKET_LABELS[issueBucket(item)],
    item.project?.name ?? "",
    item.agent ?? "",
    ISSUE_GROUPS.find(([key]) => key === issueGroup(item))?.[1],
  ]
    .join(" ")
    .toLowerCase();
}

export function issueBucket(item: IssueRow): "needs" | "done" | "active" | "queued" {
  const group = issueGroup(item);
  return group === "needs" || group === "queued" || group === "done" ? group : "active";
}
