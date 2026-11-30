import { esc } from "./format";
import { renderMarkup } from "./theme";

type DoctorCheck = { name: string; ok: boolean; detail: string; fix?: string; note?: boolean };

let latest: readonly DoctorCheck[] = [];

export function latestDoctorChecks(): readonly DoctorCheck[] {
  return latest;
}

function checkItem(check: DoctorCheck): string {
  const [tone, label] = check.note
    ? ["warn", "Note"]
    : check.ok
      ? ["ok", "OK"]
      : ["err", "Missing"];
  return `<li class="flex flex-col gap-1 border-t border-border py-2 first:border-t-0" data-doctor-check="${esc(check.name)}"><span class="row"><span class="pill ${tone}">${label}</span><b>${esc(check.name)}</b><span class="muted min-w-0">${esc(check.detail)}</span></span>${!check.ok && check.fix ? `<span class="text-sm">${esc(check.fix)}</span>` : ""}</li>`;
}

export function renderDoctorChecks(checks: readonly DoctorCheck[] | null, error = ""): string {
  const heading =
    '<div class="col items-start gap-3"><h2>Prerequisites</h2><button class="btn" type="button" data-doctor-refresh>Check again</button></div>';
  const failing = checks?.filter((check) => !check.ok) ?? [];
  const passing = checks?.filter((check) => check.ok) ?? [];
  const notes = passing.filter((check) => check.note).length;
  const body =
    error !== ""
      ? `<p class="text-state-failed" role="alert">${esc(error)}</p>`
      : checks === null
        ? '<p class="muted">Checking…</p>'
        : `<div class="col min-w-0 gap-2" data-doctor-checks>${failing.length ? `<ul class="m-0 list-none p-0" aria-label="Missing prerequisites">${failing.map(checkItem).join("")}</ul>` : ""}${
            passing.length
              ? `<details data-doctor-passing><summary>${!failing.length && passing.length > 1 ? "All " : ""}${passing.length} ${passing.length === 1 ? "check passes" : "checks pass"}${notes ? `, ${notes} with a note` : ""}</summary><ul class="m-0 list-none p-0" aria-label="Passing prerequisites">${passing.map(checkItem).join("")}</ul></details>`
              : ""
          }</div>`;
  return `<section class="settings-section" data-settings-page="integrations">${heading}${body}</section>`;
}

export function createDoctorChecks() {
  let root: HTMLElement | undefined;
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
      root?.removeEventListener("click", click);
      root = next;
      engine = nextEngine;
      root.addEventListener("click", click);
      if (engine) void load();
    },
  };
}
