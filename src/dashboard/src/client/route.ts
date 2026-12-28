import { journalCaught } from "../journal";
import {
  isUserSettingsPage,
  workspacePageAddress,
  workspacePageAt,
  type UserSettingsPage,
  type WorkspacePage,
} from "./settings-pages";
import { DASHBOARD_PATH, isDashboardPath } from "../../../dashboard-links";
import { isAliasKind, type AliasKind } from "../aliases";

export type Route =
  | { view: "overview" }
  | { view: "runners"; id: string | null }
  | { view: "issues"; id: string | null }
  | { view: "alias"; kind: AliasKind | "questions"; id: string }
  | { view: "mergeQueue" }
  | { view: "costs" }
  | { view: "findings" }
  | { view: "evidence"; id: string | null }
  | { view: "notebooks" }
  | { view: "settings"; page?: UserSettingsPage }
  | { view: "workspace"; page?: WorkspacePage; plugin?: string };

export function routerBase(pathname: string): string {
  return isDashboardPath(pathname) ? DASHBOARD_PATH : "";
}

export function parseRoute(path: string): Route {
  return matchRoute(path) ?? { view: "overview" };
}

export function matchRoute(path: string): Route | null {
  const parts = path
    .replace(/^#/, "")
    .split("/")
    .filter((part) => part.length > 0)
    .map(decodePart);
  const head = parts[0];
  const id = parts[1] ?? null;
  if (isAliasKind(head)) {
    if (id === null) return { view: "issues", id: null };
    return parts.length === 2 ? { view: "alias", kind: head, id } : null;
  }
  switch (head) {
    case undefined:
    case "overview":
    case "queue":
      return { view: "overview" };
    case "runners":
      return { view: "runners", id };
    case "issues":
      return { view: "issues", id };
    case "questions":
      if (id === null) return { view: "issues", id: null };
      return parts.length === 2 ? { view: "alias", kind: head, id } : null;
    case "epics":
      return { view: "issues", id: null };
    case "merge-queue":
      return { view: "mergeQueue" };
    case "costs":
      return parts.length === 1 ? { view: "costs" } : null;
    case "findings":
      return { view: "findings" };
    case "evidence":
      return { view: "evidence", id };
    case "notebooks":
      return { view: "notebooks" };
    case "settings":
      return isUserSettingsPage(id) ? { view: "settings", page: id } : { view: "settings" };
    case "workspace": {
      if (id === "plugins" && parts.length === 4)
        return { view: "workspace", page: id, plugin: `${parts[2]}:${parts[3]}` };
      const page = workspacePageAt(id);
      return page ? { view: "workspace", page } : { view: "workspace" };
    }
    default:
      return null;
  }
}

export function routePath(route: Route): string {
  if (route.view === "overview") return "/";
  if (route.view === "workspace" && route.plugin)
    return `/workspace/plugins/${route.plugin.split(":").map(encodeURIComponent).join("/")}`;
  if (route.view === "workspace")
    return route.page ? `/workspace/${workspacePageAddress(route.page)}` : "/workspace";
  if (route.view === "settings") return route.page ? `/settings/${route.page}` : "/settings";
  if (route.view === "mergeQueue") return "/merge-queue";
  if (route.view === "costs") return "/costs";
  if (route.view === "findings") return "/findings";
  if (route.view === "notebooks") return "/notebooks";
  if (route.view === "alias") return `/${route.kind}/${encodeURIComponent(route.id)}`;
  return route.id ? `/${route.view}/${encodeURIComponent(route.id)}` : `/${route.view}`;
}

export function routeHref(route: Route): string {
  const page = (globalThis as { location?: { pathname: string } }).location;
  return `${routerBase(page?.pathname ?? "")}${routePath(route)}`;
}

export type RouteResource =
  | "overview"
  | "issue"
  | "issues"
  | "mergeQueue"
  | "evidenceGallery"
  | "evidence"
  | null;

export function routeResource(route: Route): RouteResource {
  if (route.view === "overview") return "overview";
  if (route.view === "issues") return route.id === null ? "issues" : "issue";
  if (route.view === "mergeQueue") return "mergeQueue";
  if (route.view === "evidence") return route.id === null ? "evidenceGallery" : "evidence";
  return null;
}

export function issueListRedirect(path: string): string | null {
  const parts = path
    .replace(/^#/, "")
    .split("/")
    .filter((part) => part.length > 0);
  return parts.length === 1 && (isAliasKind(parts[0]) || parts[0] === "questions")
    ? "/issues"
    : null;
}

function decodePart(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch (caughtError1) {
    journalCaught(caughtError1, "route.decodePart.decodeURIComponent", null);
    return part;
  }
}

export const pluginHref = (id: string) =>
  routeHref({ view: "workspace", page: "plugins", plugin: id });
