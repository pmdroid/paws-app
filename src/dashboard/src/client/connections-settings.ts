import { journalCaught } from "../journal";
import { initializeMcpConnections } from "./mcp-connections-settings";
import { mountPersonalPlugins } from "./plugin-personal";
import { connectionSummary, type Connections, type Clients } from "./account-summary";
import type { ViewStatus } from "./issue-tracker";
import { onSettingsVisit, loadWhenShown } from "./settings-loads";
import { renderMarkup } from "./theme";

const SOURCES_PATH = "/api/settings/issue-sources";

async function hasTrackers(): Promise<boolean> {
  const response = await fetch(SOURCES_PATH + "/identities", { cache: "no-store" });
  if (!response.ok) throw new Error(`Tracker accounts request failed (${response.status}).`);
  return ((await response.json()) as { sources: unknown[] }).sources.length > 0;
}

export type ConnectionsOptions = {
  csrfToken: string;
  /* Invariant: A local Paws has one owner and no sign-in, so it shows no MCP connections. */
  local: boolean;
  codeHostMissing: boolean;
  summary?: (value: ViewStatus) => void;
};

export function initializeConnections(root: HTMLElement, options: ConnectionsOptions): void {
  const { csrfToken, local } = options;
  if (local && options.codeHostMissing) initializeEmptyNote(root);
  const plugins = document.createElement("div");
  root.append(plugins);
  let entries: Connections | null | undefined;
  let clients: Clients | null | undefined = local ? { connections: [] } : undefined;
  let visible = false;
  const report = () => {
    if (!visible || !root.isConnected) return;
    options.summary?.(
      entries === null || clients === null
        ? { tone: "warn", label: "Connections unavailable" }
        : !entries || !clients
          ? { tone: "mute", label: "Checking connections" }
          : connectionSummary(entries, clients),
    );
  };
  onSettingsVisit("connections", (shown) => {
    visible = shown;
    report();
  });
  loadWhenShown("connections", () =>
    mountPersonalPlugins(plugins, (list) => {
      entries = list ? { entries: list } : null;
      report();
    }),
  );
  if (!local)
    initializeMcpConnections(root, csrfToken, (list) => {
      clients = list ? { connections: list } : null;
      report();
    });
}

function initializeEmptyNote(root: HTMLElement) {
  const section = document.createElement("section");
  section.hidden = true;
  root.append(section);
  loadWhenShown("connections", () => {
    void hasTrackers()
      .then((found) => {
        section.hidden = found;
        renderMarkup(
          section,
          `<p class="settings-empty" data-connections-empty>Nothing to connect yet. Add a tracker or code host plugin first.</p>`,
        );
      })
      .catch((error: unknown) => {
        journalCaught(error, "connections-settings.trackers", null);
      });
  });
}
