import { journalCaught } from "../journal";
import { esc } from "./format";
import { loadWhenShown } from "./settings-loads";
import { renderMarkup } from "./theme";

const PATH = "/api/mcp-connections";

type Connection = {
  id: string;
  label: string;
  client: string | null;
  scopes: string[];
  repositories: string[] | null;
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  state: "active" | "expired" | "revoked";
};

const STATE_LABEL: Record<Connection["state"], string> = {
  active: "Active",
  expired: "Expired",
  revoked: "Revoked",
};

function day(iso: string | null): string {
  if (iso === null) return "Never";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
}

function connectionRow(connection: Connection): string {
  const client = connection.client ?? "Unknown client";
  const repositories =
    connection.repositories === null
      ? "All repositories you can see"
      : connection.repositories.join(", ");
  return `<div class="ds-setting" data-connection="${esc(connection.id)}">
    <div><span>${esc(connection.label)}</span><span class="ds-hint">${esc(client)}</span></div>
    <div class="ds-controls">
      <span>${STATE_LABEL[connection.state]}</span>
      <span class="ds-hint">${esc(repositories)}</span>
      <span class="ds-hint">Created ${esc(day(connection.createdAt))}. ${connection.state === "revoked" ? `Revoked ${esc(day(connection.revokedAt))}` : `${connection.state === "expired" ? "Expired" : "Expires"} ${esc(day(connection.expiresAt))}`}. Last used ${esc(day(connection.lastUsedAt))}.</span>
      ${connection.state === "active" ? '<button class="btn" type="button" data-revoke>Revoke</button>' : ""}
    </div>
  </div>`;
}

function emptyText(origin: string): string {
  const endpoint = `${origin}/mcp`;
  return `<p class="ds-hint">No connections yet. Add <code>${esc(endpoint)}</code> as an MCP server in your client, then sign in when it asks. In Claude Code, run <code>claude mcp add --transport http paws ${esc(endpoint)}</code>.</p>`;
}

export function initializeMcpConnections(root: HTMLElement, csrfToken: string): void {
  const section = document.createElement("section");
  section.id = "mcp-connections";
  section.dataset.settingsPage = "account";
  section.setAttribute("aria-labelledby", "mcp-connections-title");
  root.append(section);

  const paint = (content: string, status = "") =>
    renderMarkup(
      section,
      `<div class="ds-settings-section"><h2 id="mcp-connections-title" class="text-[length:var(--t-head)]!">MCP connections</h2><p class="ds-hint">MCP clients you signed in to Paws. They can read Paws but not change it.</p>${content}<p class="empty:hidden" role="status">${esc(status)}</p></div>`,
    );

  async function request(method: "GET" | "POST", body?: { id: string }) {
    const response = await fetch(body ? `${PATH}/revoke` : PATH, {
      method,
      cache: "no-store",
      headers: { "content-type": "application/json", "x-paws-csrf": csrfToken },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) throw new Error(`MCP connections request failed (${response.status}).`);
    return (await response.json()) as { connections?: Connection[]; revoked?: boolean };
  }

  function show(connections: Connection[], status = "") {
    paint(
      connections.length === 0
        ? emptyText(window.location.origin)
        : connections.map(connectionRow).join(""),
      status,
    );
    const feedback = section.querySelector<HTMLElement>('[role="status"]')!;
    for (const button of section.querySelectorAll<HTMLButtonElement>("[data-revoke]")) {
      const row = button.closest<HTMLElement>("[data-connection]")!;
      const id = row.dataset.connection!;
      const label = connections.find((entry) => entry.id === id)?.label ?? "this connection";
      button.addEventListener("click", () => {
        if (!confirm(`Revoke ${label}? Its client loses access on its next request.`)) return;
        button.disabled = true;
        feedback.textContent = "Revoking…";
        void request("POST", { id })
          .then(() => load("Connection revoked."))
          .catch((error: unknown) => {
            journalCaught(error, "mcp-connections-settings.revoke", null);
            feedback.textContent = "Could not revoke the connection. Try again.";
            button.disabled = false;
          });
      });
    }
  }

  async function load(status = "") {
    try {
      const data = await request("GET");
      show(data.connections ?? [], status);
    } catch (error) {
      journalCaught(error, "mcp-connections-settings.load", null);
      try {
        paint(
          '<p role="alert">Could not load MCP connections.</p><button class="btn" type="button" data-retry>Try again</button>',
        );
      } catch (caught) {
        // The section was removed while the request ran, for example by a sign-out.
        journalCaught(caught, "mcp-connections-settings.load.paint", null);
        return;
      }
      section.querySelector("[data-retry]")?.addEventListener("click", () => void load());
    }
  }

  paint("", "Loading MCP connections…");
  loadWhenShown("account", () => void load());
}
