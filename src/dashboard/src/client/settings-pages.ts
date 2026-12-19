import { routePath, type Route } from "./route";

export const USER_SETTINGS_PAGES = [
  {
    id: "account",
    name: "Your account",
    description: "Manage your sign-in and public GitHub credit.",

    sections: ["Linear account", "Sign out", "Linear updates", "GitHub credit"],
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

    sections: ["Services and access", "More workspace settings"],
  },
  {
    id: "agents",
    name: "Agents",
    description:
      "Choose the agents that implement and review your work. Sign in to each agent in Settings › Agent accounts.",
    sections: [
      "Global defaults",
      "Allowed agents and models",
      "Label presets",
      "Implementer",
      "Reviewer",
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
    description: "Repository access.",

    sections: ["GitHub access"],
  },
  {
    id: "closeout",
    name: "Closeout",
    description:
      "What Closeout runs again after a fix and which tests it picks, from each repository's .agents/closeout.yaml. GitHub CI still runs the full suite before a merge.",

    sections: ["Reruns", "Test selection"],
  },
  {
    id: "storage",
    name: "Storage",
    description: "Object storage, Closeout log retention, disk use and cleanups.",

    sections: [
      "Storage kind",
      "Closeout logs",
      "Disk use",
      "Cleanup schedule and rules",
      "Cleanup history",
      "Clean up the Paws server",
    ],
  },
  {
    id: "limits",
    name: "Queue and limits",
    description: "How long work may wait and run, and how much runs at once.",

    sections: ["Queue", "Time limits", "Most items one person or project runs at once"],
  },
  {
    id: "item-limits",
    name: "Item limits",
    description:
      "How many agent turns and how many dollars of agent spend one issue may use before Paws asks a person.",
    sections: ["Agent turns per issue", "Agent spend per issue, USD"],
  },
  {
    id: "alerts",
    name: "Alerts",
    description: "Configure Slack delivery and mute individual alert kinds.",
    sections: ["Slack", "Muted"],
  },
  {
    id: "telemetry",
    name: "Telemetry",
    description: "Export metrics, alerts, item events and traces to an OpenTelemetry collector.",

    sections: ["Export to OpenTelemetry", "Destination", "What to export", "Send test"],
  },
  {
    id: "splits",
    name: "Issue splits",
    description:
      "Whether agents may split a too-big issue into sub-issues, and when splits stop needing a person's approval.",

    sections: [
      "Splits",
      "Most sub-issues in one split",
      "Approved splits before splits are automatic",
    ],
  },
  {
    id: "issue-vms",
    name: "Issue VMs",
    description:
      "An issue VM is a machine of its own for one delegated issue. Paws makes it when the issue starts, lets it sleep while the issue waits, and deletes it after the sleep time set below. Set who may use them, where they run and what they may cost.",

    sections: ["Who may use them", "Extra usage", "VM hosts", "Cloud providers", "Cost"],
  },
  {
    id: "runner-vms",
    name: "Runner VMs",
    description:
      "Where Create VM can make runner VMs, whether each key still works, and the key that joins them to your tailnet.",

    sections: ["VM providers", "Network", "Tailnet requirements"],
  },
  {
    id: "brief",
    name: "Agent instructions",
    description: "What coding agents are told: the brief, skills and hooks.",

    sections: ["Agent brief", "Template", "Preview", "Skills", "Repository skill roots", "Hooks"],
  },
  {
    id: "integrations",
    name: "Integrations",
    description: "Connect the services your workspace uses.",

    sections: ["GitHub", "Configure the GitHub App", "Slack", "Linked members", "Prerequisites"],
  },
  {
    id: "webhooks",
    name: "Webhooks",
    description: "Send signed project events to an HTTPS endpoint.",
    sections: ["Add a subscription", "Subscriptions", "Recent deliveries"],
  },
  {
    id: "mcp-servers",
    name: "MCP servers",
    description:
      "Connect MCP servers such as Datadog or Sentry. Agents get only the read-only tools you allow.",

    sections: ["Header values", "Fetch tools", "Allowed tools", "Slack channel"],
  },
  {
    id: "slack-agent",
    name: "Slack agent",
    description:
      "Choose a model for Slack chat, test it, and select it or your runners as the backend.",

    sections: ["Model", "API key", "Test and activate", "Return to the runner"],
  },
  {
    id: "performance",
    name: "Performance",
    description:
      "Why Paws is slow: event-loop lag, queues, calls to Linear and GitHub, and where an issue's time goes.",

    sections: [
      "At a glance",
      "Where an issue's time goes",
      "Responsiveness",
      "Queues",
      "Linear, GitHub and the dashboard",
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
    description: "Review changes to workspace access and settings.",

    sections: ["Recent changes"],
  },
  {
    id: "experimental",
    name: "Experimental",
    description: "Features that are still being tried out. Each is off until an admin turns it on.",

    sections: [
      "Planning sessions",
      "Pull request label tool",
      "Continue linked pull requests",
      "Move waiting work to a free runner",
      "MCP servers",
      "Slack agent and connections",
      "Runner image",
      "Standalone VMs",
    ],
  },
] as const;

export const SETTINGS_PAGES = [...USER_SETTINGS_PAGES, ...WORKSPACE_PAGES];

export type UserSettingsPage = (typeof USER_SETTINGS_PAGES)[number]["id"];
export type WorkspacePage = (typeof WORKSPACE_PAGES)[number]["id"];
export type SettingsPage = UserSettingsPage | WorkspacePage;

let settingsAdmin = false;
type Experiment = "mcpServers" | "slackAgent";
const experimentsShown: Record<Experiment, boolean> = { mcpServers: false, slackAgent: false };
/**
 * Workspace pages that exist only while their experimental switch is on. A page behind
 * `slackAgent` is also closed to direct links; MCP servers keeps its earlier behaviour.
 */
const PAGE_EXPERIMENT: Partial<Record<string, Experiment>> = {
  overview: "slackAgent",
  "mcp-servers": "mcpServers",
  "slack-agent": "slackAgent",
};
const pageShown = (page: string | null | undefined) => {
  const experiment = PAGE_EXPERIMENT[page ?? ""];
  return experiment === undefined || experimentsShown[experiment];
};
const closedToLinks = (page: string | null | undefined) =>
  PAGE_EXPERIMENT[page ?? ""] === "slackAgent" && !experimentsShown.slackAgent;
const closedLanding = (page: string | null | undefined): SettingsPage =>
  settingsAdmin && isWorkspacePage(page) ? "agents" : "account";
export const userSettingsPages = () =>
  USER_SETTINGS_PAGES.filter((page) => !closedToLinks(page.id));
let shownWorkspacePages: readonly (typeof WORKSPACE_PAGES)[number][] = WORKSPACE_PAGES.filter(
  (page) => pageShown(page.id),
);
const pageListeners = new Set<() => void>();

/** Workspace pages in the menu: a page behind an experimental switch only while it is on. */
export function workspacePages(): readonly (typeof WORKSPACE_PAGES)[number][] {
  return shownWorkspacePages;
}

export function setExperimentShown(experiment: Experiment, on: boolean): void {
  if (experimentsShown[experiment] === on) return;
  experimentsShown[experiment] = on;
  shownWorkspacePages = WORKSPACE_PAGES.filter((page) => pageShown(page.id));
  for (const listener of [...pageListeners]) listener();
}

export function experimentShown(experiment: Experiment): boolean {
  return experimentsShown[experiment];
}

/** Reads the experimental switches so the menu shows their pages. */
export async function loadExperimentsShown(): Promise<void> {
  const response = await fetch("/api/settings/experimental", { cache: "no-store" });
  if (!response.ok) throw new Error(`Experimental settings failed (${response.status}).`);
  const flags = (await response.json()) as { mcpServers?: boolean; slackAgent?: boolean };
  setExperimentShown("mcpServers", flags.mcpServers === true);
  setExperimentShown("slackAgent", flags.slackAgent === true);
}

export function onWorkspacePagesChange(listener: () => void): () => void {
  pageListeners.add(listener);
  return () => pageListeners.delete(listener);
}
const settingsRoleListeners = new Set<() => void>();
const MEMBER_PAGES: readonly string[] = [
  "agents",
  "repositories",
  "item-limits",
  "splits",
  "issue-vms",
  "experimental",
];
const SELF_EXPLAINING_PAGES: readonly string[] = ["integrations"];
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
    : SETTINGS_PAGES.filter((page) => memberCanOpen(page.id) && !closedToLinks(page.id));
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
  if (closedToLinks(route.page)) return closedLanding(route.page);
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
  if (head === "settings" && closedToLinks(page)) return "/settings/account";
  if (head === "workspace" && closedToLinks(page))
    return settingsAdmin ? "/workspace/agents" : "/settings/account";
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

export function renderSettingsPage(requested: SettingsPage = "account"): string {
  const page = closedToLinks(requested)
    ? closedLanding(requested)
    : settingsAdmin || memberCanOpen(requested)
      ? requested
      : "account";
  const current = SETTINGS_PAGES.find((entry) => entry.id === page)!;
  if (page === "merging")
    return `<div class="merging-page"><h1>${current.name}</h1><p class="merging-lede">${current.description}</p><div id="merge-settings"></div></div>`;
  if (page === "agent-accounts")
    return `<div id="agent-account-settings">${agentAccountsHeader()}</div>`;
  if (page === "webhooks")
    return `<h1>${current.name}</h1><div class="settings-body min-w-0 space-y-4"><p class="sub">${current.description}</p><div id="webhook-settings"></div></div>`;
  if (page === "overview")
    return `<div class="settings-overview"><h1>${current.name}</h1><p class="settings-overview-lede">${current.description}</p><div id="settings-overview"></div></div>`;
  return `<h1>${current.name}</h1><div class="settings-body min-w-0 space-y-4"><p class="${SELF_EXPLAINING_PAGES.includes(page) ? "sub sr-only" : "sub"}">${current.description}</p>${page === "repositories" ? '<div id="repositories-settings"></div>' : page === "agents" ? '<div id="agent-settings" class="agent-settings"></div>' : page === "brief" ? '<div id="brief-settings" class="agent-settings"></div><div id="skill-settings" class="skill-settings"></div><div id="hook-settings" class="skill-settings"></div>' : page === "storage" ? '<div id="storage-settings" class="agent-settings"></div><div id="storage-disk-settings" class="agent-settings"></div>' : page === "alerts" ? '<div id="alert-settings" class="agent-settings"></div>' : page === "telemetry" ? '<div id="telemetry-settings" class="agent-settings"></div>' : page === "issue-vms" ? '<div id="issue-vm-settings" class="agent-settings"></div>' : page === "splits" ? '<div id="split-settings" class="skill-settings"></div>' : page === "experimental" ? '<div id="experimental-settings" class="skill-settings"></div>' : page === "runner-vms" ? '<div id="runner-vm-keys" class="agent-settings"></div>' : page === "closeout" ? '<div id="closeout-settings" class="agent-settings"></div>' : page === "performance" ? '<div id="performance-settings"></div>' : page === "limits" ? '<div id="queue-settings" class="skill-settings"></div><div id="time-limit-settings" class="skill-settings"></div>' : page === "item-limits" ? '<div id="item-limit-settings" class="skill-settings"></div>' : page === "integrations" ? '<div id="doctor-checks"></div>' : page === "mcp-servers" ? '<div id="mcp-server-settings" class="skill-settings"></div>' : page === "slack-agent" ? '<div id="slack-agent-settings"></div>' : ""}</div>`;
}
