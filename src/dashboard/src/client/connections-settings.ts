import { journalCaught } from "../journal";
import { esc } from "./format";
import { initializeLinearSettings, type UpdateScope } from "./linear-settings";
import { initializeMcpConnections } from "./mcp-connections-settings";
import { mountPersonalPlugins } from "./plugin-personal";
import { loadWhenShown } from "./settings-loads";
import { renderMarkup } from "./theme";
import { settingsRow, settingsSection } from "./ui/design-markup";
import { initializeWorkspaceAttribution } from "./workspace-attribution";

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
  const credit = !local || !options.codeHostMissing;
  initializeTrackers(root, csrfToken, {
    updates: !local,
    empty: credit ? "" : "Nothing to connect yet. Add a tracker or GitHub plugin first.",
  });
  const plugins = document.createElement("div");
  root.append(plugins);
  loadWhenShown("connections", () => mountPersonalPlugins(plugins));
  if (credit) initializeWorkspaceAttribution(root, csrfToken, local ? "owner" : "operator");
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
  const outcome = new URLSearchParams(window.location.search).get("tracker");
  const notice = outcome === "failed" ? "Tracker sign-in failed. Try again." : "";
  async function load(message = notice) {
    const sources = await readTrackers();
    if (updates) showUpdates(updatesHost, csrf, "personal", sources);
    section.hidden = !sources.length && !message && !empty;
    if (!sources.length && !message) {
      renderMarkup(section, `<p class="settings-empty" data-connections-empty>${esc(empty)}</p>`);
      return;
    }
    let rows = settingsSection("Tracker accounts");
    for (const { source, label, linked } of sources) {
      const hint = linked
        ? "Linked to your account."
        : "Sign in to let Paws recognize issues you delegate.";
      const action = linked ? "unlink" : "link";
      const text = (linked ? "Unlink " : "Link ") + label;
      rows += settingsRow(
        { label, hint },
        `<button class="btn" type="button" data-tracker="${esc(source)}" value="${action}">${esc(text)}</button>`,
      );
    }
    renderMarkup(
      section,
      `${rows}<p class="ds-hint empty:hidden" role="status">${esc(message)}</p>`,
    );
  }
  async function change(button: HTMLButtonElement) {
    button.disabled = true;
    const feedback = section.querySelector<HTMLElement>('[role="status"]')!;
    feedback.textContent = "";
    try {
      const endpoint = `${SOURCES_PATH}/${encodeURIComponent(button.dataset.tracker!)}/${button.value}`;
      const response = await fetch(endpoint, { method: "POST", headers: { "x-paws-csrf": csrf } });
      const data = await response.json();
      if (!response.ok)
        feedback.textContent = data.error ?? "Could not update your tracker account.";
      else if (button.value === "unlink") await load("Tracker account unlinked.");
      else {
        const url = new URL(data.redirect);
        if (url.protocol !== "https:") throw new Error();
        window.location.assign(url.href);
      }
    } catch {
      feedback.textContent = "Could not update your tracker account. Try again.";
    } finally {
      button.disabled = false;
    }
  }
  section.addEventListener("click", (event) => {
    const button = (event.target as Element).closest<HTMLButtonElement>("[data-tracker]");
    if (button) void change(button);
  });
  loadWhenShown("connections", () => {
    void load().catch(() => {
      section.hidden = false;
      section.textContent = "Tracker accounts could not be loaded. Reload to try again.";
    });
  });
}
