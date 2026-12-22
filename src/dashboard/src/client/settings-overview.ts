import { journalCaught } from "../journal";
import { latestDoctorChecks } from "./doctor-checks";
import { esc } from "./format";
import { routeHref } from "./route";
import {
  onSettingsRoleChange,
  openableSettingsPages,
  settingsAreEditable,
  settingsPageRoute,
  type SettingsPage,
  type WorkspacePage,
} from "./settings-pages";
import { settingsStatus } from "./settings-markup";
import { typing } from "./shortcuts";
import { renderMarkup } from "./theme";
import { settingsSection } from "./ui/design-markup";
import { workspaceReader } from "./workspace";

type Flags = Record<string, boolean | undefined>;
type Summaries = {
  flags: Flags | null;
  doctor: { missing: number; checks: number } | null;
};

type Destination = Exclude<WorkspacePage, "overview">;

const GROUPS: readonly (readonly [string, readonly Destination[]])[] = [
  ["Services and access", ["integrations", "webhooks", "members", "audit"]],
  [
    "Agents and work",
    ["agents", "brief", "repositories", "closeout", "merging", "limits", "item-limits"],
  ],
  ["Virtual machines", ["issue-vms", "runner-vms"]],
  ["System", ["storage", "telemetry", "alerts", "performance", "experimental", "debug"]],
];

const SWITCH_NAMES: Record<string, string> = {
  prLabelTool: "Pull request label tool",
  linkedPullRequests: "Continue linked pull requests",
  pullRequestArtifacts: "Pull request artifacts",
  pluginSystem: "Plugin system",
};

const empty = (): Summaries => ({ flags: null, doctor: null });
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

function pageState(id: SettingsPage, summaries: Summaries): string {
  if (id === "experimental" && summaries.flags) {
    const switches = Object.keys(SWITCH_NAMES);
    const on = switches.filter((key) => summaries.flags![key] === true).length;
    return `<span>${on === 0 ? "All off" : `${on} of ${switches.length} on`}</span>`;
  }
  if (id === "integrations" && summaries.doctor)
    return summaries.doctor.missing === 0
      ? settingsStatus("ok", `All ${plural(summaries.doctor.checks, "prerequisite")} pass`)
      : settingsStatus("bad", `${plural(summaries.doctor.missing, "prerequisite")} missing`);
  return "";
}

type Page = ReturnType<typeof openableSettingsPages>[number];

/** The rest of a description belongs to the page itself. */
const firstSentence = (text: string) => text.split(/(?<=\.) (?=[A-Z])/, 1)[0]!;

function row(page: Page, summaries: Summaries): string {
  const state = pageState(page.id, summaries);
  return `<li class="settings-overview-row" data-overview-page="${page.id}"><a href="${esc(routeHref(settingsPageRoute(page.id)))}" data-overview-link="${page.id}">${esc(page.name)}</a><p>${esc(firstSentence(page.description))}</p>${state && `<div class="settings-overview-state">${state}</div>`}</li>`;
}

/** Workspace destinations an admin may open. A member gets nothing: the page is admin-only. */
export function renderOverview(summaries: Summaries): string {
  if (!settingsAreEditable()) return "";
  const pages = new Map(openableSettingsPages().map((page) => [page.id, page]));
  return `<div data-design-primitive><div>${GROUPS.map(([title, ids]) => {
    const rows = ids.flatMap((id) => pages.get(id) ?? []).map((page) => row(page, summaries));
    return `<section data-overview-group="${esc(title)}">${settingsSection(title)}<ul role="list">${rows.join("")}</ul></section>`;
  }).join("")}</div></div>`;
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
      roleWatch = new AbortController();
      onSettingsRoleChange(changed, roleWatch.signal);
      if (moved) reset();
      paint();
      if (engine) load();
    },
  };
}
