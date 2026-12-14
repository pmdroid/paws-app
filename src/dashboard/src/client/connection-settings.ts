import { journalCaught } from "../journal";
import { readCsrfToken } from "./csrf";
import { esc } from "./format";
import { routeHref } from "./route";
import { experimentShown, settingsAreEditable } from "./settings-pages";
import { renderMarkup } from "./theme";

type Connection = {
  id: string;
  provider: string;
  identityKind: string;
  externalInstallationId: string | null;
  endpoint: string;
  state: string;
  health: string;
  failure: string | null;
};
type Read = { operation: string; resource: string };
type Grant = Read & { id: string; connectionId: string; destination: string };
type Preview = { destination: string; available: Read[]; waiting: Read[] };
type Access = { connections: Connection[]; grants: Grant[]; preview: Preview[] };
export type ConnectionRequest = (method: string, path: string, body?: unknown) => Promise<unknown>;

const CONNECTIONS = "/api/settings/connections";
const ACCESS = `${CONNECTIONS}/access`;
const WHERE: Record<string, string> = { planning: "Planning sessions", code: "Coding runs" };

function fetchRequest(engine: string): ConnectionRequest {
  return async (method, path, body) => {
    const response = await fetch(new URL(path, engine), {
      method,
      cache: "no-store",
      headers: {
        Accept: "application/json",
        ...(method === "GET"
          ? {}
          : { "x-paws-csrf": readCsrfToken(document), "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const data = await response.json().catch((error: unknown) => {
      journalCaught(error, "connection-settings.request.json", null);
      return {};
    });
    if (!response.ok) throw new Error(data.error ?? `Request failed (${response.status}).`);
    return data;
  };
}

function connectionStatus(view: Connection): { label: string; next: string | null } {
  if (view.state === "disconnected") return { label: "Disconnected", next: "Reconnect it" };
  if (view.state === "expired") return { label: "Expired", next: "Refresh or reconnect it" };
  if (view.state === "unverified")
    return { label: "Not verified", next: "Check it in Integrations" };
  if (view.state !== "active" || view.health === "failing")
    return { label: "Failed", next: view.failure ?? "Reconnect it" };
  return { label: view.health === "ok" ? "Active · last read passed" : "Active", next: null };
}

const identity = (view: Connection) =>
  `${view.provider} · ${view.externalInstallationId ?? new URL(view.endpoint).host}`;
const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;
const link = (page: "integrations" | "mcp-servers" | "experimental", label: string) =>
  `<div class="row"><a class="btn" href="${esc(routeHref({ view: "workspace", page }))}">${label}</a></div>`;
const button = (action: string, label: string, kind = "") =>
  `<button class="btn${kind}" type="button" data-connections="${esc(action)}">${esc(label)}</button>`;
const row = (label: string, hint: string, right: string, attrs = "") =>
  `<div class="ds-setting"${attrs}><div><span>${label}</span><p class="ds-hint">${hint}</p></div><div class="col">${right}</div></div>`;
const heading = (title: string, hint: string) =>
  `<h2 class="ds-settings-section">${title}</h2><p class="ds-hint">${hint}</p>`;
const option = (value: string, label: string, selected: boolean) =>
  `<option value="${esc(value)}"${selected ? " selected" : ""}>${esc(label)}</option>`;
const reads = (list: Read[]) =>
  `<ul class="col">${list.map((r) => `<li><span class="mono">${esc(r.operation)}</span> on <span class="mono">${esc(r.resource)}</span></li>`).join("")}</ul>`;

export function createConnectionSettings(
  makeRequest: (engine: string) => ConnectionRequest = fetchRequest,
) {
  let root: HTMLElement | null = null;
  let request: ConnectionRequest | null = null;
  let access: Access | null = null;
  let busy = false;
  let note: { text: string; failed: boolean } | null = null;
  let draft: Record<string, string> = { destination: "planning" };

  const rules = (id: string) =>
    access?.grants.filter((grant) => grant.connectionId === id).length ?? 0;
  const named = (id: string) => access?.connections.find((view) => view.id === id);
  const shared = () =>
    (access?.connections ?? []).filter((view) => view.identityKind !== "personal_grant");

  const connectionRow = (view: Connection) => {
    const status = connectionStatus(view);
    const actions = button(`disconnect:${view.id}`, "Disconnect", " danger");
    return row(
      esc(identity(view)),
      esc(view.identityKind.replace("_", " ")),
      `<p class="ds-status" data-connection-status="${view.id}">${esc(status.label)} · ${plural(rules(view.id), "access rule")}</p>${status.next ? `<p class="ds-hint">Next: ${esc(status.next)}</p>` : ""}${view.state === "disconnected" ? "" : `<div class="row">${actions}</div>`}`,
      ` data-connection="${view.id}"`,
    );
  };

  const ruleRow = (grant: Grant) => {
    const view = named(grant.connectionId);
    return row(
      reads([grant]),
      `${WHERE[grant.destination]} · ${view ? esc(identity(view)) : "connection gone"}`,
      `<div class="row">${button(`revoke:${grant.id}`, "Remove rule")}</div>`,
      ` data-grant="${grant.id}"`,
    );
  };

  const formMarkup = () => {
    const usable = shared().filter((view) => view.state === "active" && view.provider !== "slack");
    if (usable.length === 0)
      return '<p class="sub">Connect a shared service before adding a rule.</p>';
    const field = (id: string, label: string, hint: string, control: string) =>
      row(`<label for="connections-${id}">${label}</label>`, hint, control);
    const select = (id: string, options: string) =>
      `<select id="connections-${id}">${options}</select>`;
    const input = (id: string) =>
      `<input id="connections-${id}" type="text" autocomplete="off" value="${esc(draft[id] ?? "")}">`;
    const destinations = Object.entries(WHERE)
      .map(([id, label]) => option(id, label, id === draft.destination))
      .join("");
    const connections =
      option("", "Choose a connection", !draft.connection) +
      usable.map((v) => option(v.id, identity(v), v.id === draft.connection)).join("");
    return `<form id="connections-form" class="col" novalidate><fieldset class="col"${busy ? " disabled" : ""}>${field("connection", "Connection", "", select("connection", connections))}${field("destination", "Where", "", select("destination", destinations))}${field("operation", "Read operation", "get, list, search or read, such as sentry.list_issues", input("operation"))}${field("resource", "Resource", "One exact project, service or account", input("resource"))}<div class="row"><button class="btn primary" type="submit">Add access rule</button></div></fieldset></form>`;
  };

  const previewRow = (entry: Preview) => {
    const waiting = entry.waiting.length
      ? `<p class="ds-hint">Allowed but not offered until MCP connections are on, the catalog lists the tool and its read test passed:</p>${reads(entry.waiting)}`
      : "";
    const body = entry.available.length
      ? reads(entry.available)
      : '<p class="ds-hint">Nothing.</p>';
    return row(
      WHERE[entry.destination]!,
      "",
      body + waiting,
      ` data-preview="${entry.destination}"`,
    );
  };

  const paint = () => {
    if (!root) return;
    if (!settingsAreEditable()) return renderMarkup(root, "");
    const message = note
      ? `<p class="settings-message${note.failed ? " err" : ""}" role="${note.failed ? "alert" : "status"}">${esc(note.text)}</p>`
      : "";
    if (access === null) return renderMarkup(root, message);
    renderMarkup(
      root,
      `<section class="col">${message}${heading("Connected services", "A connection exposes no data on its own: each read needs an access rule.")}${shared().map(connectionRow).join("") || '<p class="sub">No shared connections yet.</p>'}${row("Linear, GitHub, Slack, Sentry, AWS and MCP", "Apps, workspace keys, roles and machine grants", `<p class="ds-hint" data-providers>Adding these from here isn't available yet. Personal-only accounts can't serve shared reads.</p>${link("integrations", "Manage in Integrations")}`)}` +
        `${heading("Access rules", "Everything is denied until a rule allows it.")}${access.grants.map(ruleRow).join("") || '<p class="sub" data-grants-empty>No access rules. Nobody can read through a connection.</p>'}${formMarkup()}` +
        `${heading("Who can receive what", "What Paws offers each destination now.")}${access.preview.map(previewRow).join("")}${row("Slack channel and DMs", "Everyone in the approved channel, and every DM", '<p class="ds-hint" data-preview="slack">Nothing. Slack chat doesn\'t use connection reads yet.</p>')}` +
        `${row("MCP servers", "Set up with header values", experimentShown("mcpServers") ? `<p class="ds-hint" data-mcp-exposure>Their allowed tools reach every agent run, and Slack where enabled, without an access rule, so they aren't in this preview.</p>${link("mcp-servers", "Manage in MCP servers")}` : `<p class="ds-hint" data-mcp-prerequisite>MCP servers are off. Turn them on to use MCP connections.</p>${link("experimental", "Experimental")}`)}</section>`,
    );
  };

  const read = () => {
    for (const id of ["connection", "destination", "operation", "resource"]) {
      const value = root?.querySelector<HTMLInputElement>(`#connections-${id}`)?.value;
      if (value !== undefined) draft[id] = value.trim();
    }
  };

  const load = async () => {
    access = (await request!("GET", ACCESS)) as Access;
  };

  const run = async (work: () => Promise<string>) => {
    busy = true;
    note = { text: "Saving…", failed: false };
    paint();
    try {
      note = { text: await work(), failed: false };
    } catch (error) {
      journalCaught(error, "connection-settings.run", null);
      note = { text: error instanceof Error ? error.message : "Try again.", failed: true };
    }
    busy = false;
    paint();
  };

  const disconnectWarning = (view: Connection) => {
    const effect = ["linear", "github", "slack"].includes(view.provider)
      ? "Paws stops reading through the installed app. The app stays installed."
      : "Paws deletes the stored credential. Reconnecting needs a new one.";
    return `Disconnect ${identity(view)} for the whole workspace? ${effect} Its ${plural(rules(view.id), "access rule")} stop allowing reads at once.`;
  };

  const click = (event: Event) => {
    const action = (event.target as Element).closest<HTMLElement>("[data-connections]")?.dataset
      .connections;
    if (!action || busy || !request) return;
    read();
    const [verb, arg = ""] = action.split(":");
    const send = request;
    if (verb === "revoke")
      return void run(async () => {
        access = (await send("DELETE", `${ACCESS}/${arg}`)) as Access;
        return "Access rule removed. Who can receive what shows what is still allowed.";
      });
    const view = named(arg);
    if (verb !== "disconnect" || !view || !confirm(disconnectWarning(view))) return;
    void run(async () => {
      await send("DELETE", `${CONNECTIONS}/${arg}`);
      await load();
      return `Disconnected ${identity(view)}.`;
    });
  };

  const submit = (event: Event) => {
    event.preventDefault();
    if (!request || busy) return;
    read();
    const send = request;
    void run(async () => {
      access = (await send("POST", ACCESS, {
        connectionId: draft.connection ?? "",
        destination: draft.destination,
        operation: draft.operation ?? "",
        resource: draft.resource ?? "",
      })) as Access;
      draft = { ...draft, operation: "", resource: "" };
      return "Access rule added.";
    });
  };

  return {
    mount(next: HTMLElement, engine: string | null) {
      if (root === next) return;
      for (const [name, handler] of [
        ["click", click],
        ["submit", submit],
      ] as const) {
        root?.removeEventListener(name, handler);
        next.addEventListener(name, handler);
      }
      root = next;
      request = engine ? makeRequest(engine) : null;
      [access, busy] = [null, false];
      if (!request || !settingsAreEditable()) return paint();
      note = { text: "Loading connections…", failed: false };
      paint();
      void load()
        .then(() => (note = null))
        .catch((error: unknown) => {
          journalCaught(error, "connection-settings.load", null);
          note = { text: error instanceof Error ? error.message : "Could not load.", failed: true };
        })
        .finally(paint);
    },
  };
}
