import { readCsrfToken } from "./csrf";
import { esc } from "./format";
import { pluginHref, routeHref } from "./route";
import { settingsStatus } from "./settings-markup";
import { settingsRow } from "./ui/design-markup";

async function send(engine: string, path: string, method: string, body: unknown, failed: string) {
  const file = body instanceof ArrayBuffer;
  const response = await fetch(engine ? new URL(path, engine) : path, {
    method,
    cache: "no-store",
    headers: {
      "content-type": file ? "application/gzip" : "application/json",
      "x-paws-csrf": readCsrfToken(document),
    },
    body: file ? body : body ? JSON.stringify(body) : undefined,
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || failed);
  return result;
}

export const pluginSettingsRequest = (engine: string, method: string, body?: unknown, query = "") =>
  send(engine, `/api/settings/plugins${query}`, method, body, "Cannot load plugins.");

export const pressPluginButton = (engine: string, body: unknown) =>
  send(engine, "/api/settings/plugins/actions", "POST", body, "The plugin couldn’t do this.");

/* Security: Without a repository these are the values of the person who is signed in. */
export const savePluginValues = (
  engine: string,
  body: {
    pluginId: string;
    repository?: string;
    expectedRevision: number;
    values: Record<string, unknown>;
  },
) => send(engine, "/api/settings/plugins/values", "PUT", body, "Paws couldn’t save this.");

export const pluginPackagesRequest = (engine: string, method: string, body?: unknown, query = "") =>
  send(
    engine,
    `/api/settings/plugin-packages${query}`,
    method,
    body,
    "Paws could not load the plugins.",
  );

export const newIssuePlaceRequest = (engine: string, method: string, body?: unknown, query = "") =>
  send(
    engine,
    `/api/settings/new-issue-place${query}`,
    method,
    body,
    "Paws couldn’t load the places for new issues.",
  );

export const pluginLink = ({ id, label }: { id: string; label: string }) =>
  `<a href="${esc(pluginHref(id))}">${esc(label)}</a>`;

/* Why: A page that shows a plugin's work names the plugin and leads to it. */
export const pluginLinks = (plugins: readonly { id: string; label: string }[]) =>
  plugins.length
    ? `<p class="ds-hint" data-plugin-links>${plugins.length === 1 ? "Plugin" : "Plugins"}: ${plugins.map(pluginLink).join(", ")}</p>`
    : "";

export const codeHostMissingRow = (hint: string) =>
  `<div data-code-host-missing>${settingsRow(
    { label: "Code host", hint },
    `${settingsStatus("attention", "No code host is connected")}<div><a href="${routeHref({ view: "workspace", page: "plugins" })}">Open Plugins</a></div>`,
  )}</div>`;

let waiting = "";
/* Why: A removed plugin has no page of its own, so the Plugins page that opens instead says why. */
export function openPluginsWithNote(open: (path: string) => void, note: string): void {
  waiting = note;
  open("/workspace/plugins");
}
export function takePluginsNote(): string {
  const note = waiting;
  waiting = "";
  return note;
}
