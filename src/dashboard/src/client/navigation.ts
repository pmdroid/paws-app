import type { Route } from "./route";

export const PAGES = {
  overview: { title: "Overview" },
  issues: { title: "Issues" },
  question: { title: "Issues" },
  mergeQueue: { title: "Merge queue" },
  costs: { title: "Costs" },
  projects: { title: "Projects" },
  repositories: { title: "Repositories" },
  findings: { title: "Findings" },
  evidence: { title: "Evidence" },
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
    views: ["overview", "issues", "notebooks", "mergeQueue", "findings"],
  },
  { label: "Manage", views: ["projects", "costs", "repositories", "runners"] },
] as const;
