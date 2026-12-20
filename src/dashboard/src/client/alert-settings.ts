import { journalCaught } from "../journal";
import { readCsrfToken } from "./csrf";
import { esc } from "./format";
import { readHealthAlerts, renderHealthAlerts, type HealthAlert } from "./health-alerts";
import { renderMarkup } from "./theme";

type Settings = { muted: string[] };
type Kind = { id: string; label: string };
type Message = { text: string; failed: boolean };

const toggle = (name: string, on: boolean, label: string) =>
  `<label class="ds-choice flex-nowrap!"><input type="checkbox" role="switch" name="${name}"${on ? " checked" : ""}><span class="ds-choice-mark ds-choice-toggle" aria-hidden="true"></span><span class="min-w-0">${esc(label)}</span></label>`;

async function request<T>(engine: string, method = "GET", body?: unknown) {
  const response = await fetch(new URL("/api/settings/alerts", engine), {
    method,
    cache: "no-store",
    headers: {
      Accept: "application/json",
      ...(method === "GET"
        ? {}
        : { "Content-Type": "application/json", "x-paws-csrf": readCsrfToken(document) }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }).catch((error: unknown) => journalCaught(error, "alert-settings.request", null));
  const data = ((await response?.json().catch(() => null)) ?? {}) as T & { error?: string };
  return { ok: response?.ok === true, data };
}

export function createAlertSettings() {
  let root: HTMLElement | null = null;
  let engine: string | null = null;
  let generation = 0;
  let saved: Settings | null = null;
  let draft: Settings | null = null;
  let kinds: Kind[] = [];
  let busy = false;
  let message: Message | null = null;
  let active: HealthAlert[] | null | undefined;
  const key = (settings: Settings | null) =>
    settings && JSON.stringify({ ...settings, muted: settings.muted.toSorted() });
  const dirty = () => key(saved) !== key(draft);
  const note = (status: Message | null, hook: string) =>
    status
      ? `<p class="settings-message${status.failed ? " err" : ""}" role="${status.failed ? "alert" : "status"}" ${hook}>${esc(status.text)}</p>`
      : "";

  const paint = () => {
    if (!root) return;
    const activeList =
      active === undefined
        ? note({ text: "Loading active alerts…", failed: false }, "")
        : active === null
          ? note({ text: "Alerts couldn't be loaded.", failed: true }, "")
          : renderHealthAlerts(active, new Date().toISOString()) ||
            '<p class="sub">No active alerts.</p>';
    const activeSection = `<section class="settings-section"><div class="settings-label"><h2>Active</h2></div><div class="col">${activeList}</div></section>`;
    if (!draft) {
      renderMarkup(
        root,
        `${engine ? activeSection : ""}<section class="settings-section"><div class="col">${note(message ?? { text: "Loading alert settings…", failed: false }, "")}</div></section>`,
      );
      return;
    }
    const { muted } = draft;
    renderMarkup(
      root,
      `${activeSection}<form id="alert-settings-form" class="col" novalidate><fieldset class="col"${busy ? " disabled" : ""}>
      ${note(message, "")}
      <div class="row"><button class="btn primary" type="submit"${dirty() && !busy ? "" : " disabled"}>Save</button></div>
      <section class="settings-section"><div class="settings-label"><h2>Muted</h2><p class="sub">Paws doesn't export muted alerts to OpenTelemetry.</p></div><div class="col">${kinds.map((kind) => toggle(`mute:${kind.id}`, muted.includes(kind.id), kind.label)).join("")}</div></section>
      </fieldset></form>`,
    );
  };

  const load = async () => {
    if (!engine) return;
    const started = ++generation;
    message = null;
    paint();
    const [settings, alerts] = await Promise.all([
      request<Settings & { kinds: Kind[] }>(engine),
      readHealthAlerts(),
    ]);
    if (started !== generation) return;
    active = alerts;
    if (!settings.ok) {
      message = { text: settings.data.error ?? "Could not load alert settings.", failed: true };
      return paint();
    }
    ({ kinds } = settings.data);
    saved = { muted: settings.data.muted };
    draft = structuredClone(saved);
    paint();
  };

  const save = async () => {
    if (!engine || !draft || busy || !dirty()) return;
    const started = generation;
    busy = true;
    message = { text: "Saving…", failed: false };
    paint();
    const result = await request<Settings>(engine, "PUT", draft);
    if (started !== generation) return;
    if (result.ok) {
      saved = { muted: result.data.muted };
      draft = structuredClone(saved);
    }
    message = result.ok
      ? { text: "Alert settings saved.", failed: false }
      : { text: result.data.error ?? "Could not save alert settings.", failed: true };
    busy = false;
    paint();
  };

  const change = (event: Event) => {
    const input = event.target as HTMLInputElement;
    if (!draft) return;
    if (input.name.startsWith("mute:")) {
      const id = input.name.slice(5);
      draft.muted = input.checked
        ? [...draft.muted, id]
        : draft.muted.filter((kind) => kind !== id);
    } else return;
    message = null;
    paint();
  };
  const submit = (event: Event) => {
    event.preventDefault();
    void save();
  };

  return {
    mount(next: HTMLElement, nextEngine: string | null) {
      if (root === next && engine === nextEngine) return;
      const listeners = { change, submit };
      for (const [type, listener] of Object.entries(listeners)) {
        root?.removeEventListener(type, listener);
        next.addEventListener(type, listener);
      }
      root = next;
      engine = nextEngine;
      [saved, draft, message, busy] = [null, null, null, false];
      active = undefined;
      if (engine) void load();
      else {
        generation += 1;
        message = { text: "Connect to your Paws dashboard to manage alerts.", failed: true };
        paint();
      }
    },
  };
}
