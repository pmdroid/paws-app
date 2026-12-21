import { journalCaught } from "../journal";
import { esc } from "./format";
import { loadWhenShown } from "./settings-loads";
import { renderMarkup } from "./theme";

const PATH = "/api/mcp-connections";
const WRITE_SCOPE = "paws:work:write";

type Connection = {
  id: string;
  label: string;
  client: string | null;
  scopes: string[];
  repositories: string[] | null;
  startRepositories?: string[];
  startableRepositories?: string[];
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

function startForm(startable: readonly string[], advance: readonly string[]): string {
  const chosen = new Set(advance);
  const choices = startable
    .map(
      (name) =>
        `<label class="ds-choice"><input type="checkbox" name="start-repository" value="${esc(name)}"${chosen.has(name) ? " checked" : ""}><span class="ds-choice-mark ds-choice-checkbox" aria-hidden="true"></span><span class="min-w-0">${esc(name)}</span></label>`,
    )
    .join("");
  return `<form data-start-form hidden><fieldset><legend class="ds-hint">Approve starts in advance in</legend><div data-design-primitive>${choices}</div></fieldset><button class="btn primary" type="submit">Save</button> <button class="btn" type="button" data-cancel>Cancel</button></form>`;
}

function connectionRow(connection: Connection): string {
  const client = connection.client ?? "Unknown client";
  const repositories =
    connection.repositories === null
      ? "All repositories you can see"
      : connection.repositories.join(", ");
  const write = connection.scopes.includes(WRITE_SCOPE);
  const advance = connection.startRepositories ?? [];
  const startable = connection.startableRepositories ?? [];
  const starts = write
    ? `<span data-write>Can add and start work</span>
      <span class="ds-hint" data-start-repositories>${advance.length === 0 ? "Every start waits for your approval." : `Starts approved in advance in ${esc(advance.join(", "))}.`}</span>
      ${connection.state === "active" && startable.length > 0 ? `<button class="btn" type="button" data-edit-starts>Change approved repositories</button>${startForm(startable, advance)}` : ""}`
    : "";
  return `<div class="ds-setting" data-connection="${esc(connection.id)}">
    <div><span>${esc(connection.label)}</span><span class="ds-hint">${esc(client)}</span></div>
    <div class="ds-controls">
      <span>${STATE_LABEL[connection.state]}</span>
      <span class="ds-hint">${esc(repositories)}</span>
      ${starts}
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
      `<div class="ds-settings-section"><h2 id="mcp-connections-title" class="text-[length:var(--t-head)]!">MCP connections</h2><p class="ds-hint">MCP clients you signed in to Paws. They can read Paws; one you let add work can also ask to start it.</p>${content}<p class="empty:hidden" role="status">${esc(status)}</p></div>`,
    );

  async function request(
    method: "GET" | "POST",
    body?: { id: string } | { id: string; startRepositories: string[] },
  ) {
    const target =
      body === undefined
        ? PATH
        : "startRepositories" in body
          ? `${PATH}/start-repositories`
          : `${PATH}/revoke`;
    const response = await fetch(target, {
      method,
      cache: "no-store",
      headers: { "content-type": "application/json", "x-paws-csrf": csrfToken },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) throw new Error(`MCP connections request failed (${response.status}).`);
    return (await response.json()) as { connections?: Connection[] };
  }

  function show(connections: Connection[], status = "") {
    paint(
      connections.length === 0
        ? emptyText(window.location.origin)
        : connections.map(connectionRow).join(""),
      status,
    );
    const feedback = section.querySelector<HTMLElement>('[role="status"]')!;
    for (const button of section.querySelectorAll<HTMLButtonElement>("[data-edit-starts]")) {
      const row = button.closest<HTMLElement>("[data-connection]")!;
      const connection = connections.find((entry) => entry.id === row.dataset.connection);
      if (connection !== undefined) editStarts(row, connection, feedback);
    }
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

  function editStarts(row: HTMLElement, connection: Connection, feedback: HTMLElement) {
    const form = row.querySelector<HTMLFormElement>("[data-start-form]")!;
    const edit = row.querySelector<HTMLButtonElement>("[data-edit-starts]")!;
    const controls = () =>
      form.querySelectorAll<HTMLButtonElement | HTMLInputElement>("button, input");
    edit.addEventListener("click", () => {
      form.hidden = false;
      edit.hidden = true;
    });
    form.querySelector("[data-cancel]")!.addEventListener("click", () => {
      form.hidden = true;
      edit.hidden = false;
    });
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const startRepositories = [
        ...form.querySelectorAll<HTMLInputElement>('input[name="start-repository"]'),
      ]
        .filter((input) => input.checked)
        .map((input) => input.value);
      for (const control of controls()) control.disabled = true;
      feedback.textContent = "Saving…";
      void request("POST", { id: connection.id, startRepositories })
        .then(() => load("Approved repositories saved."))
        .catch((error: unknown) => {
          journalCaught(error, "mcp-connections-settings.start-repositories", null);
          feedback.textContent = "Could not save the approved repositories. Try again.";
          for (const control of controls()) control.disabled = false;
        });
    });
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
