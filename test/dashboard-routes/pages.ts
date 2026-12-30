import { settingsPage, spa, type RouteEntry } from "./entry";

const USER_SETTINGS_PAGE_IDS = ["account", "agent-accounts", "connections", "vm-costs"];

const WORKSPACE_PAGE_IDS = [
  "helpers",
  "merging",
  "storage",
  "limits",
  "item-limits",
  "alerts",
  "virtual-machines",
  "brief",
  "webhooks",
  "health",
  "agent-accounts",
  "members",
  "audit",
  "plugins",
  "experimental",
];

export const PAGE_ROUTES: RouteEntry[] = [
  spa("/", "overview", "canonical", "PAS-903"),
  spa("/issues", "issues", "canonical", "PAS-901"),
  spa("/issues/:id", "issues", "canonical", "PAS-901"),
  spa("/questions/:id", "question", "canonical", "PAS-904"),
  spa("/notebooks", "notebooks", "canonical", "PAS-2293"),
  spa("/costs", "costs", "canonical", "PAS-3098"),
  spa("/projects", "projects", "canonical", "PAS-5011"),
  spa("/repositories", "repositories", "canonical", "src/repository-checks"),
  spa("/repositories/:owner/:repo", "repositories", "canonical", "src/repository-checks"),
  spa("/merge-queue", "mergeQueue", "canonical", "PAS-905"),
  spa("/evidence", "evidence", "canonical", "PAS-906"),
  spa("/evidence/:id", "evidence", "canonical", "PAS-906"),
  spa("/runners", "runners", "preserved", "src/runner-control"),
  spa("/runners/:id", "runners", "preserved", "src/runner-control"),
  spa("/findings", "findings", "preserved", "src/dashboard"),
  spa("/settings", "settings", "preserved", "src/settings"),
  ...USER_SETTINGS_PAGE_IDS.map((id) => settingsPage("settings", id, "preserved", "src/settings")),
  spa("/workspace", "workspace", "canonical", "PAS-2086"),
  settingsPage("workspace", "overview", "canonical", "PAS-3706"),
  ...WORKSPACE_PAGE_IDS.map((id) => settingsPage("workspace", id, "canonical", "PAS-2086")),
  spa("/workspace/plugins/:kind/:name", "workspace", "canonical", "PAS-4700"),
  {
    surface: "html",
    method: "GET",
    pattern: "index.html",
    disposition: "canonical",
    owner: "PAS-895",
  },
  {
    surface: "html",
    method: "GET",
    pattern: "transcript.html",
    disposition: "canonical",
    owner: "PAS-895",
  },
];
