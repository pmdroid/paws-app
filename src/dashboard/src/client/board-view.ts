import { workspaceReader } from "./workspace-identity";
import { journalCaught } from "../journal";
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

export function boardSetting(key: string) {
  try {
    return localStorage.getItem(key + "." + workspaceReader());
  } catch (error) {
    journalCaught(error, "board.read", null);
    return null;
  }
}
export function saveBoardSetting(key: string, value: string) {
  try {
    localStorage.setItem(key + "." + workspaceReader(), value);
  } catch (error) {
    journalCaught(error, "board.save", null);
  }
}
