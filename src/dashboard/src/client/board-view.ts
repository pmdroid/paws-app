import { workspaceReader } from "./workspace-identity";
import { journalCaught } from "../journal";
import type { IssueStateFilter } from "./issue-filter";
import type { Route } from "./route";

export function showsBoard(route: Route, search: string) {
  const params = new URLSearchParams(search);
  return (
    route.view === "issues" &&
    route.id === null &&
    params.get("view") !== "list" &&
    !params.has("state") &&
    !params.has("archive")
  );
}

// Why: Direct backlog links open the saved proposals with Start and Edit. Explicit list views keep their inspector, sorting and repository filters.
export function showsBacklog(search: string) {
  const params = new URLSearchParams(search);
  return (
    params.get("state") === "backlog" &&
    params.get("view") !== "list" &&
    !["preview", "repo", "status", "group", "sort", "archive"].some((key) => params.has(key))
  );
}

export function boardSetting(key: string) {
  try {
    return localStorage.getItem(key + "." + workspaceReader());
  } catch (error) {
    journalCaught(error, "board.read", null);
    return null;
  }
}
export const SHOW_CANCELLED = "paws.issues.showCancelled";
export const showsCancelled = () => boardSetting(SHOW_CANCELLED) === "yes";
// Why: A link to the Cancelled tab would otherwise open an empty list without its tab.
export const shownTab = (tab: IssueStateFilter) =>
  tab === "cancelled" && !showsCancelled() ? "all" : tab;
export function saveBoardSetting(key: string, value: string) {
  try {
    localStorage.setItem(key + "." + workspaceReader(), value);
  } catch (error) {
    journalCaught(error, "board.save", null);
  }
}
