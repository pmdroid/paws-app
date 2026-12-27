import { esc } from "./format";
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
};

let latest: readonly DoctorCheck[] = [];

export function latestDoctorChecks(): readonly DoctorCheck[] {
  return latest;
}

const NAMES: Record<string, string> = {
  home: "Paws home folder",
  "linear-client": "Linear OAuth client",
  "tailscale-authkey": "Tailscale auth key",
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
  const [state, word] = check.note
    ? (["attention", "Note"] as const)
    : check.ok
      ? (["ok", "OK"] as const)
      : (["bad", "Missing"] as const);
  const hint = check.ok ? undefined : check.fix;
  return `<div data-doctor-check="${esc(check.name)}">${settingsRow(
    { label: check.label ?? checkName(check.name), ...(hint ? { hint } : {}) },
    settingsStatus(state, `${word} · ${check.detail}`),
  )}</div>`;
}

export function renderDoctorChecks(checks: readonly DoctorCheck[] | null, error = ""): string {
  const failing = checks?.filter((check) => !check.ok) ?? [];
  const passing = checks?.filter((check) => check.ok) ?? [];
  const notes = passing.filter((check) => check.note).length;
  const rows = (list: readonly DoctorCheck[]) => list.map(checkRow).join("");
  const body =
    error !== ""
      ? settingsRow(
          { label: "Checks", hint: "Check again to retry." },
          `<div role="alert">${settingsStatus("bad", error)}</div>`,
        )
      : checks === null
        ? settingsRow({ label: "Checks" }, '<p class="ds-hint" role="status">Checking…</p>')
        : `<div data-doctor-checks>${rows(failing)}${
            passing.length
              ? settingsFold(
                  {
                    id: "doctor-passing",
                    label: "Passing checks",
                    value: `${!failing.length && passing.length > 1 ? "All " : ""}${passing.length} ${passing.length === 1 ? "check passes" : "checks pass"}${notes ? `, ${notes} with a note` : ""}`,
                  },
                  rows(passing),
                )
              : ""
          }</div>`;
  return `<section data-settings-page="integrations">${settingsSection("Prerequisites")}${body}</section>`;
}

export function createDoctorChecks() {
  let root: HTMLElement | undefined;
  let header: HTMLElement | null = null;
  let engine: string | null = null;
  let generation = 0;

  const load = async () => {
    const current = ++generation;
    const target = root!;
    renderMarkup(target, renderDoctorChecks(null));
    let html: string;
    try {
      const response = await fetch(new URL("/api/settings/doctor", engine!), {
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
    if ((event.target as Element | null)?.closest("[data-doctor-refresh]")) void load();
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
