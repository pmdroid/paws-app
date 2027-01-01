import { journalCaught } from "../journal";
import {
  isUserSettingsPage,
  workspacePageAddress,
  workspacePageAt,
  type UserSettingsPage,
  type WorkspacePage,
} from "./settings-pages";
import { DASHBOARD_PATH, isDashboardPath } from "../../../dashboard-links";

const WORKFLOWS_TABS = ["files", "settings"] as const;
export type WorkflowsTab = (typeof WORKFLOWS_TABS)[number];

export type Route =
  | { view: "overview" }
  | { view: "onboarding" }
  | { view: "runners"; id: string | null }
  | { view: "issues"; id: string | null }
  | { view: "question"; id: string }
  | { view: "mergeQueue" }
  | { view: "costs" }
  | { view: "projects"; id: string | null }
  | { view: "repositories"; id: string | null }
  | { view: "page"; plugin: string }
  | { view: "workflows"; tab?: WorkflowsTab }
  | { view: "workflowRun"; id: string }
  | { view: "evidence"; id: string | null }
  | { view: "approvals"; id: string | null }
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
    .split("/")
    .filter((part) => part.length > 0)
    .map(decodePart);
  const head = parts[0];
  const id = parts[1] ?? null;
  switch (head) {
    case undefined:
      return { view: "overview" };
    case "onboarding":
      return parts.length === 1 ? { view: "onboarding" } : null;
    case "runners":
      return { view: "runners", id };
    case "issues":
      return { view: "issues", id };
    case "questions":
      return id !== null && parts.length === 2 ? { view: "question", id } : null;
    case "merge-queue":
      return { view: "mergeQueue" };
    case "costs":
      return parts.length === 1 ? { view: "costs" } : null;
    case "projects":
      if (parts.length === 1) return { view: "projects", id: null };
      return parts.length === 3 && id === "settings" ? { view: "projects", id: parts[2]! } : null;
    case "repositories":
      if (parts.length === 1) return { view: "repositories", id: null };
      return parts.length === 3 ? { view: "repositories", id: `${parts[1]}/${parts[2]}` } : null;
    case "pages":
      return id !== null && parts.length === 2 ? { view: "page", plugin: id } : null;
    case "workflows": {
      if (id === "runs" && parts.length === 3) return { view: "workflowRun", id: parts[2]! };
      const tab = WORKFLOWS_TABS.find((one) => one === id);
      return tab ? { view: "workflows", tab } : { view: "workflows" };
    }
    case "evidence":
      return { view: "evidence", id };
    case "approvals":
      return { view: "approvals", id };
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
  if (route.view === "onboarding") return "/onboarding";
  if (route.view === "overview") return "/";
  if (route.view === "workspace" && route.plugin)
    return `/workspace/plugins/${route.plugin.split(":").map(encodeURIComponent).join("/")}`;
  if (route.view === "workspace")
    return route.page ? `/workspace/${workspacePageAddress(route.page)}` : "/workspace";
  if (route.view === "settings") return route.page ? `/settings/${route.page}` : "/settings";
  if (route.view === "mergeQueue") return "/merge-queue";
  if (route.view === "costs") return "/costs";
  if (route.view === "projects")
    return route.id ? "/projects/settings/" + encodeURIComponent(route.id) : "/projects";
  if (route.view === "repositories" && route.id !== null)
    return `/repositories/${route.id.split("/").map(encodeURIComponent).join("/")}`;
  if (route.view === "page") return `/pages/${encodeURIComponent(route.plugin)}`;
  if (route.view === "workflows") return route.tab ? `/workflows/${route.tab}` : "/workflows";
  if (route.view === "workflowRun") return `/workflows/runs/${encodeURIComponent(route.id)}`;
  if (route.view === "notebooks") return "/notebooks";
  if (route.view === "question") return `/questions/${encodeURIComponent(route.id)}`;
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
  | "approvals"
  | "approval"
  | null;

export function routeResource(route: Route): RouteResource {
  if (route.view === "overview") return "overview";
  if (route.view === "issues") return route.id === null ? "issues" : "issue";
  if (route.view === "mergeQueue") return "mergeQueue";
  if (route.view === "evidence") return route.id === null ? "evidenceGallery" : "evidence";
  if (route.view === "approvals") return route.id === null ? "approvals" : "approval";
  return null;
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
