import type { Route } from "./route";

export const PAGES = {
  overview: { title: "Overview" },
  issues: { title: "Issues" },
  alias: { title: "Issues" },
  mergeQueue: { title: "Merge queue" },
  costs: { title: "Costs" },
  findings: { title: "Findings" },
  evidence: { title: "Evidence" },
  questions: { title: "Questions" },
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
    views: ["overview", "issues", "questions", "notebooks", "mergeQueue", "findings"],
  },
  { label: "Manage", views: ["costs", "runners"] },
] as const;
