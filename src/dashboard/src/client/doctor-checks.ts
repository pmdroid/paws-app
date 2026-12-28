import { ago, esc } from "./format";
import { routeHref } from "./route";
import { paintSettingsActions, settingsStatus } from "./settings-markup";
import { renderMarkup } from "./theme";
import { settingsFold, settingsRow, settingsSection } from "./ui/design-markup";

type DoctorCheck = {
  name: string;
  label?: string;
  ok: boolean;
  detail: string;
  fix?: string;
  note?: boolean;
  warn?: boolean;
  plugin?: DoctorPlugin;
};

type DoctorPlugin = { id: string; label: string; version: string; checkedAt: number | null };

let latest: readonly DoctorCheck[] = [];

export function latestDoctorChecks(): readonly DoctorCheck[] {
  return latest;
}

const NAMES: Record<string, string> = {
  home: "Paws home folder",
  "linear-client": "Linear OAuth client",
  network: "Network",
};
const WORDS: Record<string, string> = {
  acp: "ACP",
  app: "App",
  github: "GitHub",
  linear: "Linear",
  url: "URL",
};

function checkName(name: string): string {
  const words = name.split("-").map((word) => WORDS[word] ?? word);
  const text = words.join(" ");
  return NAMES[name] ?? text.charAt(0).toUpperCase() + text.slice(1);
}

function checkRow(check: DoctorCheck): string {
  const [state, word] = check.warn
    ? (["attention", "Warning"] as const)
    : check.note
      ? (["attention", "Note"] as const)
      : check.ok
        ? (["ok", "OK"] as const)
        : (["bad", "Missing"] as const);
  const hint = check.ok && !check.warn ? undefined : check.fix;
  return `<div data-doctor-check="${esc(check.name)}">${settingsRow(
    { label: check.label ?? checkName(check.name), ...(hint ? { hint } : {}) },
    settingsStatus(state, `${word} · ${check.detail}`),
  )}</div>`;
}

// Invariant: A warning passes, but it shows beside the problems so nobody has to open the fold.
const needsLook = (check: DoctorCheck) => !check.ok || check.warn === true;
const rows = (list: readonly DoctorCheck[]) => list.map(checkRow).join("");

function coreChecks(checks: readonly DoctorCheck[]): string {
  const shown = checks.filter(needsLook);
  const passing = checks.filter((check) => !needsLook(check));
  const notes = passing.filter((check) => check.note).length;
  const failing = checks.filter((check) => !check.ok).length;
  return `${rows(shown)}${
    passing.length
      ? settingsFold(
          {
            id: "doctor-passing",
            label: "Passing checks",
            value: `${!failing && passing.length > 1 ? "All " : ""}${passing.length} ${passing.length === 1 ? "check passes" : "checks pass"}${notes ? `, ${notes} with a note` : ""}`,
          },
          rows(passing),
        )
      : ""
  }`;
}

function pluginSection(plugin: DoctorPlugin, checks: readonly DoctorCheck[], now: number): string {
  const checked =
    plugin.checkedAt === null
      ? ""
      : ` · checked ${ago(new Date(plugin.checkedAt).toISOString(), new Date(now).toISOString())}`;
  const href = routeHref({ view: "workspace", page: "plugins", plugin: plugin.id });
  return `<div data-doctor-plugin="${esc(plugin.id)}">${settingsSection(plugin.label)}<p class="ds-hint">Version ${esc(plugin.version)}${esc(checked)} · <a href="${esc(href)}" aria-label="Settings of ${esc(plugin.label)}">Settings</a></p>${rows(
    [...checks.filter(needsLook), ...checks.filter((check) => !needsLook(check))],
  )}</div>`;
}

export function renderDoctorChecks(
  checks: readonly DoctorCheck[] | null,
  error = "",
  now = Date.now(),
): string {
  const body =
    error !== ""
      ? settingsRow(
          { label: "Checks", hint: "Check again to retry." },
          `<div role="alert">${settingsStatus("bad", error)}</div>`,
        )
      : checks === null
        ? settingsRow({ label: "Checks" }, '<p class="ds-hint" role="status">Checking…</p>')
        : `<div data-doctor-checks>${coreChecks(checks.filter((check) => !check.plugin))}</div>`;
  const plugins = new Map<string, { plugin: DoctorPlugin; checks: DoctorCheck[] }>();
  for (const check of checks ?? []) {
    if (!check.plugin) continue;
    const entry = plugins.get(check.plugin.id) ?? { plugin: check.plugin, checks: [] };
    entry.checks.push(check);
    plugins.set(check.plugin.id, entry);
  }
  const sections = [...plugins.values()]
    .map((entry) => pluginSection(entry.plugin, entry.checks, now))
    .join("");
  return `<section data-settings-page="integrations">${settingsSection("Prerequisites")}${body}${
    sections ? `<div data-doctor-plugins>${sections}</div>` : ""
  }</section>`;
}

export function createDoctorChecks() {
  let root: HTMLElement | undefined;
  let header: HTMLElement | null = null;
  let engine: string | null = null;
  let generation = 0;

  const load = async (fresh = false) => {
    const current = ++generation;
    const target = root!;
    renderMarkup(target, renderDoctorChecks(null));
    let html: string;
    try {
      const url = new URL("/api/settings/doctor", engine!);
      if (fresh) url.searchParams.set("fresh", "1");
      const response = await fetch(url, {
        cache: "no-store",
        headers: { Accept: "application/json" },
      });
      const result = (await response.json().catch(() => ({}))) as {
        checks?: DoctorCheck[];
        error?: string;
      };
      if (response.ok) {
        latest = result.checks ?? [];
        document.dispatchEvent(new Event("paws:doctor-checks"));
      }
      html = response.ok
        ? renderDoctorChecks(result.checks ?? [])
        : renderDoctorChecks(null, result.error ?? `Request failed (${response.status}).`);
    } catch (error) {
      html = renderDoctorChecks(null, error instanceof Error ? error.message : String(error));
    }
    if (current === generation && root === target) renderMarkup(target, html);
  };

  const click = (event: Event) => {
    if ((event.target as Element | null)?.closest("[data-doctor-refresh]")) void load(true);
  };

  return {
    mount(next: HTMLElement, nextEngine: string | null) {
      if (root === next && engine === nextEngine) return;
      header?.removeEventListener("click", click);
      root = next;
      engine = nextEngine;
      header = document.querySelector<HTMLElement>("#settings-head-actions");
      header?.addEventListener("click", click);
      paintSettingsActions(
        '<button class="btn compact" type="button" data-doctor-refresh>Check again</button>',
      );
      if (engine) void load();
    },
  };
}
