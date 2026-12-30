import { journalCaught } from "../journal";
import { esc } from "./format";
import { loadWhenShown } from "./settings-loads";
import { settingsFacts, settingsStatus } from "./settings-markup";
import { renderMarkup } from "./theme";
import { settingsChoice, settingsRow, settingsSection } from "./ui/design-markup";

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
    .map((name) =>
      settingsChoice({
        kind: "checkbox",
        name: "start-repository",
        value: name,
        defaultChecked: chosen.has(name),
        label: name,
      }),
    )
    .join("");
  return `<form data-start-form hidden><fieldset><legend class="ds-hint">Approve starts in advance in</legend><div>${choices}</div></fieldset><div class="row"><button class="btn primary" type="submit">Save</button><button class="btn" type="button" data-cancel>Cancel</button></div></form>`;
}

function connectionRow(connection: Connection): string {
  const active = connection.state === "active";
  const write = connection.scopes.includes(WRITE_SCOPE);
  const advance = connection.startRepositories ?? [];
  const startable = connection.startableRepositories ?? [];
  const canEditStarts = write && active && startable.length > 0;
  const facts: [string, string][] = [
    [
      "Repositories",
      connection.repositories === null
        ? "All repositories you can see"
        : esc(connection.repositories.join(", ")),
    ],
    ["Access", write ? "<span data-write>Can add and start work</span>" : "Can read Paws"],
  ];
  if (write)
    facts.push([
      "Starts",
      `<span data-start-repositories>${advance.length === 0 ? "Every start waits for your approval." : `Starts approved in advance in ${esc(advance.join(", "))}.`}</span>`,
    ]);
  facts.push(
    ["Last used", esc(day(connection.lastUsedAt))],
    ["Created", esc(day(connection.createdAt))],
    connection.state === "revoked"
      ? ["Revoked", esc(day(connection.revokedAt))]
      : [active ? "Expires" : "Expired", esc(day(connection.expiresAt))],
  );
  const actions = active
    ? `<div class="row" data-connection-actions>${canEditStarts ? '<button class="btn" type="button" data-edit-starts>Change approved repositories</button>' : ""}<button class="btn" type="button" data-revoke>Revoke</button></div>`
    : "";
  return `<div data-connection="${esc(connection.id)}">${settingsRow(
    {
      label: [connection.label, connection.client].filter(Boolean).join(" · "),
      hint:
        connection.repositories === null
          ? "All repositories you can see"
          : connection.repositories.join(", "),
    },
    `${settingsStatus(active ? "ok" : "off", STATE_LABEL[connection.state])}<details id="mcp-access-${esc(connection.id)}"><summary>Access details</summary>${settingsFacts(facts)}</details>${canEditStarts ? startForm(startable, advance) : ""}${actions}`,
  )}</div>`;
}

function connectRow(origin: string, empty: boolean): string {
  const endpoint = `${origin}/mcp`;
  return settingsRow(
    {
      label: "Connect a client",
      hint: "MCP clients you sign in to Paws. They can read Paws; one you let add work can also ask to start it.",
    },
    `${empty ? '<p class="ds-hint">No connections yet.</p>' : ""}<p class="ds-hint">Add <code>${esc(endpoint)}</code> as an MCP server in your client, then sign in when it asks. In Claude Code, run <code>claude mcp add --transport http paws ${esc(endpoint)}</code>.</p>`,
  );
}

export function initializeMcpConnections(
  root: HTMLElement,
  csrfToken: string,
  report?: (connections: Connection[] | null) => void,
): void {
  const section = document.createElement("section");
  section.id = "mcp-connections";
  root.append(section);

  const paint = (content: string, status = "") =>
    renderMarkup(
      section,
      `<div>${settingsSection("MCP connections")}${content}<p class="ds-hint empty:hidden" role="status">${esc(status)}</p></div>`,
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
    report?.(connections);
    paint(
      connections.length
        ? connections.map(connectionRow).join("") +
            `<details id="mcp-add"><summary>Connect a client</summary>${connectRow(window.location.origin, false)}</details>`
        : connectRow(window.location.origin, true),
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
    const actions = row.querySelector<HTMLElement>("[data-connection-actions]")!;
    const controls = () =>
      form.querySelectorAll<HTMLButtonElement | HTMLInputElement>("button, input");
    edit.addEventListener("click", () => {
      form.hidden = false;
      actions.hidden = true;
    });
    form.querySelector("[data-cancel]")!.addEventListener("click", () => {
      form.hidden = true;
      actions.hidden = false;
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
      report?.(null);
      journalCaught(error, "mcp-connections-settings.load", null);
      try {
        paint(
          '<p role="alert">Could not load MCP connections.</p><button class="btn" type="button" data-retry>Try again</button>',
        );
      } catch (caught) {
        journalCaught(caught, "mcp-connections-settings.load.paint", null);
        return;
      }
      section.querySelector("[data-retry]")?.addEventListener("click", () => void load());
    }
  }

  paint("", "Loading MCP connections…");
  loadWhenShown("connections", () => void load());
}
