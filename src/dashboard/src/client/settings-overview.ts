import { workspaceGroups } from "./workspace-groups";
import { journalCaught } from "../journal";
import { latestDoctorChecks } from "./doctor-checks";
import { esc } from "./format";
import { loadPlugins, searchPlugins, type PluginMatch } from "./plugin-search";
import { pluginHref, routeHref } from "./route";
import {
  onSettingsRoleChange,
  openableSettingsPages,
  settingsAreEditable,
  settingsPageRoute,
  type SettingsPage,
} from "./settings-pages";
import { settingsStatus } from "./settings-markup";
import { typing } from "./shortcuts";
import { renderMarkup } from "./theme";
import { BookMarked, ChevronRight, Clock3, Monitor, ShieldCheck, ArrowRight } from "lucide-react";
import { workspaceIcons } from "./workspace-navigation";
import { icon } from "./work-pages";
import type { AuditEntry } from "./workspace-audit";
import { settingsTime } from "./settings-time";
import { standaloneWorkspace, workspaceUserId } from "./workspace-identity";
import { searchSettings } from "./settings-pages";
import { workspaceReader } from "./workspace";

type Flags = Record<string, boolean | undefined>;
type Summaries = {
  flags: Flags | null;
  doctor: { missing: number; checks: number } | null;
};

const SWITCH_NAMES: Record<string, string> = {
  prLabelTool: "Pull request label tool",
  pullRequestArtifacts: "Pull request artifacts",
  notebookFlush: "Notebook turn after work",
};

const empty = (): Summaries => ({ flags: null, doctor: null });
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

function pageState(id: SettingsPage, summaries: Summaries): string {
  if (id === "experimental" && summaries.flags) {
    const switches = Object.keys(SWITCH_NAMES);
    const on = switches.filter((key) => summaries.flags![key] === true).length;
    return `<span>${on === 0 ? "All off" : `${on} of ${switches.length} on`}</span>`;
  }
  if (id === "health" && summaries.doctor)
    return summaries.doctor.missing === 0
      ? settingsStatus("ok", `All ${plural(summaries.doctor.checks, "prerequisite")} pass`)
      : settingsStatus("bad", `${plural(summaries.doctor.missing, "prerequisite")} missing`);
  return "";
}

type Page = ReturnType<typeof openableSettingsPages>[number];

const firstSentence = (text: string) => text.split(/(?<=\.) (?=[A-Z])/, 1)[0]!;

function overviewRow(page: Page, summaries: Summaries): string {
  const state = pageState(page.id, summaries);
  if (!(page.id in workspaceIcons)) return "";
  const glyph = workspaceIcons[page.id as keyof typeof workspaceIcons];
  return `<li class="settings-overview-row" data-overview-page="${page.id}"><a class="adm-row" href="${esc(routeHref(settingsPageRoute(page.id)))}" data-overview-link="${page.id}">${icon(glyph)}<div class="adm-copy"><b>${esc(page.name)}</b><p>${esc(firstSentence(page.description))}</p></div>${state && `<div class="settings-overview-state">${state}</div>`}${icon(ChevronRight)}</a></li>`;
}

function pluginRow({ id, label, section }: PluginMatch): string {
  const { plugins: glyph } = workspaceIcons;
  return `<li class="settings-overview-row"><a class="adm-row" href="${esc(pluginHref(id))}" data-overview-plugin="${esc(id)}">${icon(glyph)}<div class="adm-copy"><b>${esc(label)}</b>${section ? `<p>${esc(section)}</p>` : ""}</div>${icon(ChevronRight)}</a></li>`;
}

export function renderOverview(summaries: Summaries, plugins: readonly PluginMatch[] = []): string {
  if (!settingsAreEditable()) return "";
  const pages = new Map(openableSettingsPages().map((page) => [page.id, page]));
  return `<div data-design-primitive><div>${workspaceGroups
    .map(([title, ids]) => {
      const rows = ids
        .flatMap((id) => pages.get(id) ?? [])
        .map((page) => overviewRow(page, summaries));
      return `<section data-overview-group="${esc(title)}"><h2>${esc(title)}</h2><ul role="list">${rows.join("")}</ul></section>`;
    })
    .join(
      "",
    )}${plugins.length ? `<section data-overview-plugins><h2>Plugin settings</h2><ul role="list">${plugins.map(pluginRow).join("")}</ul></section>` : ""}<p role="status" hidden>No matching settings</p></div></div>`;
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

  let changes: AuditEntry[] | null = null;
  let repos: string[] | null = null;
  let plugins: PluginMatch[] = [];
  let searching = false;
  const field = () => root?.ownerDocument.querySelector<HTMLInputElement>("#workspace-query");
  const filter = () => {
    if (!root) return;
    const matches = new Set<string>(searchSettings(field()?.value ?? "").map((p) => p.id));
    for (const row of root.querySelectorAll<HTMLElement>("[data-overview-page]"))
      row.hidden = !matches.has(row.dataset.overviewPage!);
    for (const group of root.querySelectorAll<HTMLElement>("[data-overview-group]"))
      group.hidden = !group.querySelector("[data-overview-page]:not([hidden])");
    const notice = root.querySelector<HTMLElement>('p[role="status"]');
    if (notice)
      notice.hidden =
        plugins.length > 0 || !!root.querySelector("[data-overview-group]:not([hidden])");
  };
  const paintSummary = () => {
    const aside = root?.ownerDocument.getElementById("workspace-summary");
    if (!aside) return;
    if (!settingsAreEditable()) {
      renderMarkup(aside, "");
      return;
    }
    const checks = doctor?.reader === reader ? doctor : null;
    const count = aside.querySelector("[data-online]")?.textContent;
    const row = (path: string, glyph: typeof Monitor, title: string, detail: string) =>
      `<a class="adm-row" href="${esc(path)}">${icon(glyph)}<div class="adm-copy"><b>${esc(title)}</b>${detail}</div>${icon(ChevronRight)}</a>`;
    renderMarkup(
      aside,
      `<div data-design-primitive><div><section><h2>Workspace health</h2>
   ${row(routeHref({ view: "workspace", page: "health" }), ShieldCheck, checks ? (checks.missing ? "Needs attention" : "All checks passed") : "Prerequisites", `<small>${checks ? `${checks.checks - checks.missing} of ${checks.checks} prerequisites met` : "Check what Paws needs"}</small>`)}
   ${row(routeHref({ view: "runners", id: null }), Monitor, "Runners", `<small data-online>${esc(count || "View runner status")}</small>`)}</section>
   ${repos ? `<section><h2>Repositories <small>${repos.length}</small></h2>${repos.map((name) => `<div class="adm-row">${icon(BookMarked)}<span class="adm-copy">${esc(name)}</span></div>`).join("") || "<p>No repositories connected.</p>"}</section>` : ""}
   <section><h2>Recent changes</h2>${changes?.map((entry) => `<div class="adm-event">${icon(Clock3)}<div class="adm-copy">${esc(entry.action.replaceAll(/[._]/g, " "))} · ${esc(entry.subject)}<small>${esc(entry.actorName ?? entry.actorId ?? "Paws")} · ${settingsTime(entry.createdAt)}</small></div></div>`).join("") ?? ""}
   <a class="adm-link" href="${routeHref({ view: "workspace", page: "audit" })}">View audit history ${icon(ArrowRight)}</a></section></div></div>`,
    );
  };
  const paint = () => {
    if (!root?.isConnected) return;
    const selected = (root.ownerDocument.activeElement as HTMLElement | null)?.dataset
      ?.overviewLink;
    renderMarkup(
      root,
      renderOverview(
        { ...summaries, doctor: doctor && doctor.reader === reader ? doctor : null },
        plugins,
      ),
    );
    filter();
    paintSummary();
    if (selected) root.querySelector<HTMLElement>(`[data-overview-link="${selected}"]`)?.focus();
  };
  const search = () => {
    const show = () => {
      const next = searchPlugins(field()?.value ?? "");
      if (JSON.stringify(next) === JSON.stringify(plugins)) return;
      plugins = next;
      paint();
    };
    filter();
    show();
    const started = (field()?.value ?? "").trim() !== "";
    if (started && !searching) void loadPlugins().then(show);
    searching = started;
  };
  const load = () => {
    const current = ++generation;
    const target = engine!;
    const fresh = () => current === generation && engine === target;
    if (!settingsAreEditable()) return;
    if (root?.ownerDocument.getElementById("workspace-summary") && workspaceUserId()) {
      void read<{ entries: AuditEntry[] }>(target, "/api/workspaces/audit")
        .then((data) => {
          if (!fresh() || !data.entries) return;
          changes = data.entries.slice(0, 3);
          paintSummary();
        })
        .catch((error: unknown) => journalCaught(error, "settings-overview.audit", null));
      if (standaloneWorkspace())
        void read<{ canStart: boolean; repositories: string[] }>(target, "/api/work")
          .then((data) => {
            if (!fresh() || !data.canStart) return;
            repos = data.repositories;
            paintSummary();
          })
          .catch((error: unknown) => journalCaught(error, "settings-overview.repositories", null));
    }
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
    changes = null;
    repos = null;
    plugins = [];
    searching = false;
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
    if (
      event.key === "/" &&
      !event.defaultPrevented &&
      root?.isConnected &&
      field() &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !typing(event.target) &&
      !document.querySelector('[role="dialog"]')
    ) {
      event.preventDefault();
      field()?.focus();
      return;
    }
    if (!["j", "k"].includes(event.key) || event.metaKey || event.ctrlKey || event.altKey) return;
    if (!root?.isConnected || !root.getClientRects().length || typing(event.target)) return;
    if (root.ownerDocument.querySelector('[role="dialog"]')) return;
    const links = [
      ...root.querySelectorAll<HTMLElement>(
        "[data-overview-page]:not([hidden]) [data-overview-link]",
      ),
    ];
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
      field()?.addEventListener("input", search, { signal: roleWatch.signal });
      onSettingsRoleChange(changed, roleWatch.signal);
      if (moved) reset();
      paint();
      if (engine) load();
    },
  };
}
