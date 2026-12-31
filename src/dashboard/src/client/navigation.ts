import { pluginPageLinks } from "./plugin-page-links";
import { settingsAreEditable } from "./settings-pages";
import { hasProjects, localWorkspace } from "./workspace-identity";
import type { Route } from "./route";

export const PAGES = {
  overview: { title: "Overview" },
  onboarding: { title: "Onboarding" },
  issues: { title: "Issues" },
  question: { title: "Issues" },
  mergeQueue: { title: "Merge queue" },
  costs: { title: "Costs" },
  repositories: { title: "Repositories" },
  projects: { title: "Projects" },
  findings: { title: "Findings" },
  page: { title: "Plugin page" },
  evidence: { title: "Evidence" },
  approvals: { title: "Approvals" },
  notebooks: {
    title: "Notebooks",
    description:
      "What agents wrote down for your projects and repositories, and your own notebook. Correct an entry or undo a change.",
  },
  runners: { title: "Runners" },
  settings: { title: "Settings" },
  workspace: { title: "Workspace" },
} satisfies Record<Route["view"], { title: string; description?: string }>;

export const NAVIGATION = [
  {
    label: "Work",
    views: [
      "overview",
      "issues",
      "notebooks",
      "approvals",
      "mergeQueue",
      "findings",
      "repositories",
      "projects",
    ],
  },
  { label: "Manage", views: ["costs", "runners"] },
] as const;

export function visiblePage(view: Route["view"]) {
  if (view === "findings") return !pluginPageLinks().some(({ plugin }) => plugin === "findings");
  if (view === "projects") return settingsAreEditable() && hasProjects();
  return view !== "runners" || settingsAreEditable();
}

export function pageTitle(view: Route["view"]) {
  if (view === "costs" && !localWorkspace())
    return settingsAreEditable() ? "Workspace costs" : "My costs";
  if (view === "settings") return "My settings";
  if (view === "workspace") return "Workspace settings";
  return PAGES[view].title;
}
