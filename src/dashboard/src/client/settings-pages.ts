import { routePath, type Route } from "./route";

export const USER_SETTINGS_PAGES = [
  {
    id: "account",
    name: "Your account",
    description: "Your sign-in and public GitHub credit.",

    sections: [
      "Issue detail view",
      "Linear account",
      "Sign out",
      "Linear updates",
      "GitHub credit",
      "MCP connections",
    ],
  },
  {
    id: "agent-accounts",
    name: "Agent accounts",
    description: "One account per agent. Sign in to it on each runner.",

    sections: [
      "Add account",
      "Account name",
      "API key",
      "Setup token",
      "Sign in with",
      "Replace setup token",
    ],
  },
] as const;

export const WORKSPACE_PAGES = [
  {
    id: "overview",
    name: "Overview",
    description:
      "Where each workspace setting lives. A change on these pages applies to every member and every run.",

    sections: ["Services and access", "Agents and work", "Virtual machines", "System"],
  },
  {
    id: "agents",
    name: "Agents",
    description:
      "Choose the agents that implement and review your work. Sign in to each agent in Settings › Agent accounts.",
    sections: [
      "Global defaults",
      "Implementer",
      "Reviewer",
      "Reviewer fallback",
      "Helper",
      "Routing presets",
      "Model",
      "Effort",
    ],
  },
  {
    id: "merging",
    name: "Merging",
    description:
      "Choose how accepted pull requests reach main. An item keeps the settings it had when it started.",

    sections: [
      "Merge lanes",
      "Merge order",
      "Merges at once in a lane",
      "When main moved before the merge",
      "CI fix attempts",
      "High-risk approval",
      "High-risk paths",
      "Conflict-prone files",
      "Pull request checks",
      "Pull request comments",
      "Ignored PR comments",
      "Issues without a project",
      "Repositories and projects",
      "When Paws finishes the Linear session",
      "Suggested findings",
    ],
  },
  {
    id: "repositories",
    name: "Repositories",
    description: "Repository settings live in each repository's .agents/paws.yaml.",

    sections: [],
  },
  {
    id: "closeout",
    name: "Closeout",
    description:
      "What Closeout checks before a change is accepted, read from each repository's .agents/closeout.yaml.",
    sections: ["Source", "Re-run after a failed check", "Checks", "Test selection"],
  },
  {
    id: "storage",
    name: "Storage",
    description: "Where Paws keeps evidence and Closeout logs, and how long it keeps them.",

    sections: [
      "Destination",
      "Bucket",
      "Endpoint and region",
      "Credentials",
      "Retention",
      "Closeout logs",
      "Disk use",
    ],
  },
  {
    id: "limits",
    name: "Queue and limits",
    description: "How much work runs at once, and how long it may take.",

    sections: [
      "Queue",
      "Time limits",
      "Start timeout",
      "Running at once per person or project",
      "Implementation",
    ],
  },
  {
    id: "item-limits",
    name: "Item limits",
    description:
      "How many agent turns and how many dollars of agent spend one issue may use before Paws asks a person.",
    sections: ["Agent turns per issue", "Agent spend per issue"],
  },
  {
    id: "alerts",
    name: "Alerts",
    description: "Problems Paws sees right now. An alert goes away when its cause does.",
    sections: ["Active"],
  },
  {
    id: "telemetry",
    name: "Telemetry",
    description: "Export metrics, alerts, items and traces to an OpenTelemetry collector.",

    sections: [
      "Export OpenTelemetry",
      "Destination",
      "Preset",
      "Endpoint",
      "Protocol",
      "Header",
      "Environment",
      "What to export",
      "Send test",
    ],
  },
  {
    id: "issue-vms",
    name: "Issue VMs",
    description:
      "An issue VM is a machine of its own for one delegated issue. Paws makes it when the issue starts, lets it sleep while the issue waits, and deletes it after it has slept for the time set below.",
    sections: [
      "Who may use them",
      "Cost",
      "Issue VMs in use",
      "Extra usage",
      "VM hosts",
      "Cloud providers",
    ],
  },
  {
    id: "debug",
    name: "Debug",
    description: "Diagnostic tools for workspace administrators.",
    sections: ["Test an issue VM"],
  },
  {
    id: "runner-vms",
    name: "Runner VMs",
    description:
      "Where Create VM can make runner VMs, whether each key still works, and the key that joins them to your tailnet. Monthly runner prices land in the cost ledger.",
    sections: ["VM providers", "Network", "Runner prices"],
  },
  {
    id: "brief",
    name: "Agent instructions",
    description: "What coding agents are told: the brief, skills and hooks.",

    sections: [
      "Agent brief",
      "Template",
      "Placeholders",
      "Preview",
      "Skills",
      "Add a skill",
      "Repository skill roots",
      "Hooks",
      "Add a hook",
    ],
  },
  {
    id: "integrations",
    name: "Integrations",
    description: "Linear and GitHub connections, and the checks that tell you when one breaks.",

    sections: ["Prerequisites", "Linear", "GitHub", "GitHub App"],
  },
  {
    id: "webhooks",
    name: "Webhooks",
    description: "Connect Hoot and manage existing webhook subscriptions.",
    sections: ["Connect Hoot", "Subscriptions", "Recent deliveries"],
  },
  {
    id: "performance",
    name: "Performance",
    description:
      "Why Paws is slow: event-loop lag, queues, calls to Linear and GitHub, and where an issue's time goes.",

    sections: [
      "Linear request budget",
      "GitHub rate limit",
      "Slowest issues",
      "Delegation to merge",
      "Event loop, queues, CPU",
      "Calls and routes",
    ],
  },
  {
    id: "members",
    name: "Members",
    description: "Change roles, and revoke or restore a member's access.",

    sections: ["Role", "Revoke access", "Restore access"],
  },
  {
    id: "audit",
    name: "Audit history",
    description: "Changes to workspace access and settings.",

    sections: ["Change", "Person", "Time", "Details"],
  },
  {
    id: "experimental",
    name: "Experimental",
    description: "Features that are still being tried out. Each is off until an admin turns it on.",

    sections: [
      "Pull request label tool",
      "Continue linked pull requests",
      "Pull request artifacts",
      "Plugin system",
    ],
  },
] as const;

export const SETTINGS_PAGES = [...USER_SETTINGS_PAGES, ...WORKSPACE_PAGES];

export type UserSettingsPage = (typeof USER_SETTINGS_PAGES)[number]["id"];
export type WorkspacePage = (typeof WORKSPACE_PAGES)[number]["id"];
export type SettingsPage = UserSettingsPage | WorkspacePage;

let settingsAdmin = false;
export const userSettingsPages = () => USER_SETTINGS_PAGES;
export const workspacePages = () => WORKSPACE_PAGES;

const settingsRoleListeners = new Set<() => void>();
const MEMBER_PAGES: readonly string[] = [
  "agents",
  "repositories",
  "item-limits",
  "issue-vms",
  "experimental",
];
const memberPage = (page: string | null | undefined) => MEMBER_PAGES.includes(page ?? "");

function memberCanOpen(page: string | null | undefined): boolean {
  return isUserSettingsPage(page) || memberPage(page);
}

export function ownSettingsPages(): readonly { id: SettingsPage; name: string }[] {
  if (settingsAdmin) return userSettingsPages();
  return [...userSettingsPages(), ...WORKSPACE_PAGES.filter((page) => memberPage(page.id))];
}

export function openableSettingsPages(): readonly (typeof SETTINGS_PAGES)[number][] {
  return settingsAdmin
    ? [...userSettingsPages(), ...workspacePages()]
    : SETTINGS_PAGES.filter((page) => memberCanOpen(page.id));
}
export function settingsAreEditable(): boolean {
  return settingsAdmin;
}

export function setSettingsAdmin(admin: boolean): void {
  if (settingsAdmin === admin) return;
  settingsAdmin = admin;
  for (const listener of [...settingsRoleListeners]) listener();
}

export function onSettingsRoleChange(listener: () => void, signal: AbortSignal): void {
  settingsRoleListeners.add(listener);
  signal.addEventListener("abort", () => settingsRoleListeners.delete(listener), { once: true });
}

export function isUserSettingsPage(page: string | null | undefined): page is UserSettingsPage {
  return USER_SETTINGS_PAGES.some((entry) => entry.id === page);
}

export function isWorkspacePage(page: string | null | undefined): page is WorkspacePage {
  return WORKSPACE_PAGES.some((entry) => entry.id === page);
}

export function settingsPageRoute(page: SettingsPage): Route {
  return isWorkspacePage(page) ? { view: "workspace", page } : { view: "settings", page };
}

export function shownSettingsPage(route: Route): SettingsPage | null {
  if (route.view === "settings") return route.page ?? "account";
  if (route.view !== "workspace") return null;
  if (settingsAdmin) return route.page ?? "agents";
  return route.page && memberPage(route.page) ? route.page : "account";
}

export type SettingsMatch = { id: SettingsPage; name: string; section: string | null };

export function settingsQuery(search: string): string {
  return new URLSearchParams(search).get("q") ?? "";
}

export function searchSettings(query: string): SettingsMatch[] {
  const needle = query.trim().toLowerCase();
  const pages = openableSettingsPages();
  const has = (text: string) => text.toLowerCase().includes(needle);
  return pages.flatMap((page) => {
    const section = (page.sections as readonly string[]).find(has) ?? null;
    return has(page.name) || has(page.description) || section !== null
      ? [{ id: page.id, name: page.name, section: has(page.name) ? null : section }]
      : [];
  });
}

export function settingsSearchPath(route: Route, query: string): string {
  const current = shownSettingsPage(route);
  const matches = searchSettings(query);
  const target =
    query.trim() === "" ? null : (matches.find((match) => match.id === current) ?? matches[0]);
  const path = routePath(target ? settingsPageRoute(target.id) : route);
  return query === "" ? path : `${path}?q=${encodeURIComponent(query)}`;
}

export function settingsRedirect(path: string): string | null {
  const [head, page] = path
    .replace(/^#/, "")
    .split("/")
    .filter((part) => part.length > 0);
  if ((head === "settings" || head === "workspace") && page === "notebook") return "/notebooks";
  if ((head === "settings" || head === "workspace") && page === "member-vm")
    return "/workspace/issue-vms#vm-sizes";
  if ((head === "settings" || head === "workspace") && page === "workspace")
    return settingsAdmin ? "/workspace/integrations" : "/settings/account";
  if (head === "settings" && isWorkspacePage(page))
    return settingsAdmin || memberPage(page) ? `/workspace/${page}` : "/settings/account";
  return head === "workspace" && !settingsAdmin && !memberPage(page) ? "/settings/account" : null;
}

export function agentAccountsHeader(add = ""): string {
  const page = USER_SETTINGS_PAGES.find((entry) => entry.id === "agent-accounts")!;
  return `<header class="acct-header"><div><h1 class="acct-heading">${page.name}</h1><p class="acct-lede">${page.description}</p></div>${add}</header>`;
}

const mountPoint = (id: string, className = "") =>
  `<div id="${id}"${className ? ` class="${className}"` : ""}></div>`;

/** What each page mounts under its header. The account and access pages also use `#workspace-access`. */
const SETTINGS_BODIES: Record<Exclude<SettingsPage, "agent-accounts">, () => string> = {
  account: () => "",
  overview: () => mountPoint("settings-overview"),
  agents: () => mountPoint("agent-settings", "agent-settings"),
  merging: () => mountPoint("merge-settings"),
  brief: () =>
    mountPoint("brief-settings", "settings-instructions") +
    mountPoint("skill-settings", "settings-instructions") +
    mountPoint("hook-settings", "settings-instructions"),
  repositories: () => mountPoint("repositories-settings"),
  closeout: () => mountPoint("closeout-settings", "settings-closeout"),
  storage: () => mountPoint("storage-settings") + mountPoint("storage-disk-settings"),
  limits: () => mountPoint("limit-settings"),
  "item-limits": () => mountPoint("item-limit-settings"),
  telemetry: () => mountPoint("telemetry-settings"),
  alerts: () => mountPoint("alert-settings"),
  "issue-vms": () => mountPoint("issue-vm-settings", "settings-vms"),
  "runner-vms": () => mountPoint("runner-vm-keys", "agent-settings"),
  experimental: () => mountPoint("experimental-settings"),
  performance: () => mountPoint("performance-settings"),
  integrations: () => mountPoint("doctor-checks") + mountPoint("issue-sources"),
  webhooks: () => mountPoint("webhook-settings"),
  debug: () => mountPoint("debug-settings"),
  members: () => mountPoint("members-settings"),
  audit: () => mountPoint("audit-settings"),
};

export function renderSettingsPage(requested: SettingsPage = "account"): string {
  const page = settingsAdmin || memberCanOpen(requested) ? requested : "account";
  const current = SETTINGS_PAGES.find((entry) => entry.id === page)!;
  if (page === "agent-accounts")
    return `<div id="agent-account-settings">${agentAccountsHeader()}</div>`;
  return `<header class="settings-head"><div><h1>${current.name}</h1><p class="settings-lede">${current.description}</p></div><div id="settings-head-actions"></div></header><div class="settings-body">${SETTINGS_BODIES[page]()}</div>`;
}
