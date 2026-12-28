import { journalCaught } from "../journal";
import { esc } from "./format";
import { initializeLinearSettings, type UpdateScope } from "./linear-settings";
import { initializeMcpConnections } from "./mcp-connections-settings";
import { mountPersonalPlugins } from "./plugin-personal";
import { loadWhenShown } from "./settings-loads";
import { renderMarkup } from "./theme";

const SOURCES_PATH = "/api/settings/issue-sources";

type Tracker = { source: string; label: string; linked: boolean };

async function readTrackers(): Promise<Tracker[]> {
  const response = await fetch(SOURCES_PATH + "/identities", { cache: "no-store" });
  if (!response.ok) throw new Error(`Tracker accounts request failed (${response.status}).`);
  return ((await response.json()) as { sources: Tracker[] }).sources;
}

function showUpdates(
  host: HTMLElement,
  csrfToken: string,
  scope: UpdateScope,
  trackers: readonly Tracker[],
): void {
  if (!host.firstElementChild && trackers.some((tracker) => tracker.source === "linear"))
    initializeLinearSettings(host, csrfToken, scope);
}

export type ConnectionsOptions = {
  csrfToken: string;
  /* Invariant: A local Paws has one owner and no sign-in, so it shows no update levels and no MCP connections. */
  local: boolean;
  codeHostMissing: boolean;
};

export function initializeConnections(root: HTMLElement, options: ConnectionsOptions): void {
  const { csrfToken, local } = options;
  initializeTrackers(root, csrfToken, {
    updates: !local,
    empty:
      local && options.codeHostMissing
        ? "Nothing to connect yet. Add a tracker or GitHub plugin first."
        : "",
  });
  const plugins = document.createElement("div");
  root.append(plugins);
  loadWhenShown("connections", () => mountPersonalPlugins(plugins));
  if (!local) initializeMcpConnections(root, csrfToken);
}

/* Why: The workspace default is not personal, so admins change it on Integrations. */
export function initializeWorkspaceUpdates(root: HTMLElement, csrfToken: string): void {
  const host = document.createElement("div");
  host.dataset.settingsPage = "integrations";
  root.append(host);
  loadWhenShown("integrations", () => {
    void readTrackers()
      .then((trackers) => showUpdates(host, csrfToken, "workspace", trackers))
      .catch((error: unknown) => {
        journalCaught(error, "connections-settings.workspace-updates", null);
      });
  });
}

function initializeTrackers(
  root: HTMLElement,
  csrf: string,
  { updates, empty }: { updates: boolean; empty: string },
) {
  const section = document.createElement("section");
  section.hidden = true;
  const updatesHost = document.createElement("div");
  root.append(section, updatesHost);
  loadWhenShown("connections", () => {
    void readTrackers()
      .then((sources) => {
        if (updates) showUpdates(updatesHost, csrf, "personal", sources);
        section.hidden = Boolean(sources.length) || !empty;
        renderMarkup(section, `<p class="settings-empty" data-connections-empty>${esc(empty)}</p>`);
      })
      .catch((error: unknown) => {
        journalCaught(error, "connections-settings.trackers", null);
      });
  });
}
