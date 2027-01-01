import type { IssueListItem } from "../contract";
import { LANES, laneOf, statusSearch, type Lane } from "./meaning";

export const NO_PROJECT_FILTER = "none";

export type IssueStateFilter = Lane | "all" | "archived";
export const isStateFilter = (state: string | null): state is IssueStateFilter =>
  state === "all" || state === "archived" || LANES.some(([lane]) => lane === state);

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
      : !archived && (filter.state === "all" || row.state === filter.state)) &&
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
    state: isStateFilter(state) ? state : "all",
    owner: params.has("owner") ? (params.get("owner") === "mine" ? "mine" : "all") : savedOwner,
    project: params.get("project") ?? "",
    agent: params.get("agent") ?? "",
    query: params.get("q") ?? "",
  };
}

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

/* Invariant: The list has the lanes of the board as its groups and its filters. */
export const issueLane = ({ status }: Pick<IssueListItem, "status">): Lane => laneOf(status);

export function issueSearchText(item: IssueListItem): string {
  return [
    item.id,
    item.title,
    item.project?.name ?? "",
    item.agent ?? "",
    statusSearch(item.status),
  ]
    .join(" ")
    .toLowerCase();
}
