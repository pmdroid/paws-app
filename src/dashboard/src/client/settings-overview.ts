import { journalCaught } from "../journal";
import { latestDoctorChecks } from "./doctor-checks";
import { esc } from "./format";
import { routeHref } from "./route";
import {
  isWorkspacePage,
  onSettingsRoleChange,
  onWorkspacePagesChange,
  openableSettingsPages,
  settingsAreEditable,
  settingsPageRoute,
  type SettingsPage,
} from "./settings-pages";
import { typing } from "./shortcuts";
import { renderMarkup } from "./theme";
import { workspaceReader } from "./workspace";

type Flags = Record<string, boolean | undefined>;
type Summaries = {
  flags: Flags | null;
  mcp: { servers: number; on: number } | null;
  doctor: { missing: number; checks: number } | null;
};

const LEADING: readonly string[] = [
  "integrations",
  "slack-agent",
  "connections",
  "mcp-servers",
  "agents",
  "members",
  "audit",
  "experimental",
];

const SWITCH_NAMES: Record<string, string> = {
  planningSessions: "Planning sessions",
  prLabelTool: "Pull request label tool",
  linkedPullRequests: "Continue linked pull requests",
  pullRequestArtifacts: "Pull request artifacts",
  itemSpendBudget: "Item spend budget",
  agentTurnLimit: "Agent turn limit",
  pluginSystem: "Plugin system",
  moveStoredSessions: "Move waiting work to a free runner",
  mcpServers: "MCP servers",
  slackAgent: "Slack agent and connections",
};

const empty = (): Summaries => ({ flags: null, mcp: null, doctor: null });
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

function overviewState(id: SettingsPage, summaries: Summaries): string | null {
  if (id === "experimental" && summaries.flags) {
    const on = Object.keys(SWITCH_NAMES).filter((key) => summaries.flags![key] === true);
    if (on.length === 0) return "All off";
    const slack = on.includes("slackAgent");
    const rest = on.length - (slack ? 1 : 0);
    return slack
      ? `Slack agent and connections on${rest ? ` · ${rest} more on` : ""}`
      : `${on.length} of ${Object.keys(SWITCH_NAMES).length} on`;
  }
  if (id === "mcp-servers" && summaries.mcp)
    return summaries.mcp.servers === 0
      ? "No servers yet"
      : `${plural(summaries.mcp.servers, "server")} · ${summaries.mcp.on} on`;
  if (id === "integrations" && summaries.doctor)
    return summaries.doctor.missing === 0
      ? `All ${plural(summaries.doctor.checks, "prerequisite")} pass`
      : `${plural(summaries.doctor.missing, "prerequisite")} missing`;
  return null;
}

type Page = ReturnType<typeof openableSettingsPages>[number];

function row(page: Page, summaries: Summaries): string {
  const state = overviewState(page.id, summaries);
  const detail = state ?? (page.sections as readonly string[]).slice(0, 3).join(", ");
  return `<div class="ds-setting settings-overview-row" data-overview-page="${page.id}"><div><a href="${esc(routeHref(settingsPageRoute(page.id)))}" data-overview-link="${page.id}">${esc(page.name)}</a><p class="ds-hint">${esc(page.description)}</p></div><p class="settings-overview-state"${state ? ' role="status"' : ""}>${esc(detail)}</p></div>`;
}

function section(id: string, title: string, hint: string, rows: string[]): string {
  if (rows.length === 0) return "";
  return `<section aria-labelledby="overview-${id}"><h2 class="ds-settings-section" id="overview-${id}">${title}</h2><p class="ds-hint settings-overview-hint">${hint}</p>${rows.join("")}</section>`;
}

/** Workspace destinations an admin may open. A member gets nothing: the page is admin-only. */
export function renderOverview(summaries: Summaries): string {
  if (!settingsAreEditable()) return "";
  const workspace = openableSettingsPages().filter(
    (page) => page.id !== "overview" && isWorkspacePage(page.id),
  );
  const leading = LEADING.flatMap((id) => workspace.filter((page) => page.id === id));
  const rest = workspace.filter((page) => !LEADING.includes(page.id));
  const rows = (list: Page[]) => list.map((page) => row(page, summaries));
  return (
    section(
      "workspace",
      "Services and access",
      "Connected services, the Slack agent, agents and who may change them.",
      rows(leading),
    ) +
    section(
      "more",
      "More workspace settings",
      "How work runs, merges and is stored, for everyone.",
      rows(rest),
    )
  );
}

async function read<T>(engine: string, path: string): Promise<T> {
  const response = await fetch(new URL(path, engine), {
    cache: "no-store",
    headers: { Accept: "application/json" },
  });
  if (!response.ok) throw new Error(`Request failed (${response.status}).`);
  return (await response.json()) as T;
}

export function createSettingsOverview(currentReader: () => string = workspaceReader) {
  let root: HTMLElement | null = null;
  let engine: string | null = null;
  let reader = "";
  let summaries = empty();
  let generation = 0;
  let roleWatch: AbortController | null = null;
  let doctor: { reader: string; missing: number; checks: number } | null = null;

  const paint = () => {
    if (!root?.isConnected) return;
    const selected = (root.ownerDocument.activeElement as HTMLElement | null)?.dataset
      ?.overviewLink;
    renderMarkup(
      root,
      renderOverview({
        ...summaries,
        doctor: doctor && doctor.reader === reader ? doctor : null,
      }),
    );
    if (selected) root.querySelector<HTMLElement>(`[data-overview-link="${selected}"]`)?.focus();
  };
  const load = () => {
    const current = ++generation;
    const target = engine!;
    const fresh = () => current === generation && engine === target;
    if (!settingsAreEditable()) return;
    void read<Flags>(target, "/api/settings/experimental")
      .then((flags) => {
        if (!fresh()) return;
        summaries = { ...summaries, flags };
        paint();
      })
      .catch((error: unknown) => journalCaught(error, "settings-overview.flags", null));
    if (openableSettingsPages().some((page) => page.id === "mcp-servers"))
      void read<{ servers?: { enabled?: boolean }[] }>(target, "/api/settings/mcp-servers")
        .then(({ servers = [] }) => {
          if (!fresh()) return;
          summaries = {
            ...summaries,
            mcp: { servers: servers.length, on: servers.filter((s) => s.enabled).length },
          };
          paint();
        })
        .catch((error: unknown) => journalCaught(error, "settings-overview.mcp", null));
  };
  const reset = () => {
    generation++;
    summaries = empty();
  };
  const changed = () => {
    if (!root?.isConnected || !engine) return;
    reset();
    paint();
    load();
  };
  let pagesWatch = () => {};
  document.addEventListener("paws:doctor-checks", () => {
    const checks = latestDoctorChecks();
    doctor = {
      reader: currentReader(),
      checks: checks.length,
      missing: checks.filter((check) => !check.ok).length,
    };
    paint();
  });
  document.addEventListener("keydown", (event) => {
    if (!["j", "k"].includes(event.key) || event.metaKey || event.ctrlKey || event.altKey) return;
    if (!root?.isConnected || !root.getClientRects().length || typing(event.target)) return;
    if (root.ownerDocument.querySelector('[role="dialog"]')) return;
    const links = [...root.querySelectorAll<HTMLElement>("[data-overview-link]")];
    if (links.length === 0) return;
    const index = links.indexOf(root.ownerDocument.activeElement as HTMLElement);
    const next =
      index === -1
        ? links[0]
        : links[Math.min(links.length - 1, Math.max(0, index + (event.key === "j" ? 1 : -1)))];
    event.preventDefault();
    next!.focus();
    next!.closest(".settings-overview-row")?.scrollIntoView({ block: "nearest" });
  });

  return {
    mount(next: HTMLElement, nextEngine: string | null) {
      const nextReader = currentReader();
      if (root === next && engine === nextEngine && reader === nextReader) return;
      const moved = reader !== nextReader || engine !== nextEngine;
      root = next;
      engine = nextEngine;
      reader = nextReader;
      roleWatch?.abort();
      pagesWatch();
      roleWatch = new AbortController();
      onSettingsRoleChange(changed, roleWatch.signal);
      pagesWatch = onWorkspacePagesChange(changed);
      if (moved) reset();
      paint();
      if (engine) load();
    },
  };
}
