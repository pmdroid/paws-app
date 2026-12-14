import { journalCaught } from "../journal";
import { readCsrfToken } from "./csrf";
import { esc } from "./format";
import { routeHref } from "./route";
import { experimentShown, settingsAreEditable } from "./settings-pages";
import { renderMarkup } from "./theme";

type ConnectionState = "active" | "expired" | "unverified" | "disconnected" | "failed" | string;
type Connection = {
  id: string;
  provider: string;
  identityKind: "provider_key" | "app_installation" | "personal_grant";
  externalInstallationId: string | null;
  state: ConnectionState;
  health: "unknown" | "ok" | "failing";
  failure: string | null;
  expiresAt: number | null;
};
type Installation = {
  source: "linear" | "github" | "slack";
  status: "active" | "missing" | "unverified" | "revoked" | "mismatched";
  detail: string | null;
  organization: { id: string; name: string | null } | null;
  account: { type: string; id: string | null };
  manage: string;
  connection: Connection | null;
};
type Destination = "slack_channel" | "planning" | "code";
type Grant = {
  id: string;
  connectionId: string;
  provider: string | null;
  destination: Destination;
  channelId: string | null;
  operation: string;
  resource: string;
  modelProvider: string;
};
type Allowance = { grantId: string; provider: string; operation: string; resource: string };
type Preview = {
  destination: Destination;
  modelProvider: string | null;
  limits: { calls: number; answerBytes: number };
  closed: string | null;
  allowed: Allowance[];
};
type Access = {
  channel: { teamId: string; channelId: string } | null;
  slackModel: { provider: string | null; model: string | null; agent: string };
  connections: Connection[];
  grants: Grant[];
  preview: Preview[];
};
type McpServer = {
  id: string;
  name: string;
  enabled: boolean;
  allowedTools: string[];
  slackChannel: boolean;
  reference?: { confirmed: boolean };
};
type Listing = { installations: Installation[] };
export type ConnectionRequest = (method: string, path: string, body?: unknown) => Promise<unknown>;

const CONNECTIONS = "/api/settings/connections";
const ACCESS = "/api/settings/connections/access";
const MCP = "/api/settings/mcp-servers";
const API_MODELS = ["anthropic", "openai", "openrouter"];
const TRANSPORT_ONLY = new Set(["slack"]);

export const PROVIDERS = [
  { id: "sentry", name: "Sentry", account: "App installation", page: "integrations" },
  { id: "aws", name: "AWS", account: "Workspace role", page: "integrations" },
  { id: "mcp", name: "MCP server", account: "Provider key or machine grant", page: "mcp-servers" },
] as const;

const SOURCE_NAMES: Record<Installation["source"], string> = {
  linear: "Linear",
  github: "GitHub",
  slack: "Slack",
};
const ACCOUNT_NAMES: Record<string, string> = {
  provider_key: "Workspace key",
  app_installation: "App installation",
  personal_grant: "Personal sign-in",
  linear_app: "Linear app",
  github_app_installation: "GitHub App installation",
  slack_bot: "Slack bot",
};
const DESTINATION_NAMES: Record<Destination, string> = {
  slack_channel: "Approved Slack channel",
  planning: "Planning sessions",
  code: "Coding runs",
};

function fetchRequest(engine: string): ConnectionRequest {
  return async (method, path, body) => {
    const response = await fetch(new URL(path, engine), {
      method,
      cache: "no-store",
      headers: {
        Accept: "application/json",
        ...(method === "GET" ? {} : { "x-paws-csrf": readCsrfToken(document) }),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const data = await response.json().catch((error: unknown) => {
      journalCaught(error, "connection-settings.request.json", null);
      return {};
    });
    if (!response.ok)
      throw new Error(
        typeof data.error === "string" ? data.error : `Request failed (${response.status}).`,
      );
    return data;
  };
}

export function connectionStatus(view: Connection): { label: string; next: string | null } {
  if (view.state === "disconnected") return { label: "Disconnected", next: "Reconnect it" };
  if (view.state === "expired") return { label: "Expired", next: "Refresh or reconnect it" };
  if (view.state === "unverified")
    return { label: "Not verified", next: "Check the installation in Integrations" };
  if (view.state !== "active" || view.health === "failing")
    return { label: "Failed", next: view.failure ?? "Reconnect it" };
  return { label: view.health === "ok" ? "Active · last read passed" : "Active", next: null };
}

const installationStatus = (app: Installation) =>
  app.status === "active"
    ? app.connection
      ? "In use by Connections"
      : "Installed"
    : ({
        missing: "Not installed",
        unverified: "Not verified",
        revoked: "Removed",
        mismatched: "Owned elsewhere",
      }[app.status] ?? app.status);

const pageHref = (page: string) =>
  esc(routeHref({ view: "workspace", page: page as "integrations" }));
const button = (action: string, label: string, extra = "") =>
  `<button class="btn${extra}" type="button" data-connections="${action}">${label}</button>`;
const row = (label: string, hint: string, right: string, attrs = "") =>
  `<div class="ds-setting"${attrs}><div><span>${label}</span><p class="ds-hint">${hint}</p></div><div class="col">${right}</div></div>`;
const heading = (id: string, title: string, hint: string) =>
  `<h2 class="ds-settings-section" id="connections-${id}">${title}</h2><p class="ds-hint">${hint}</p>`;

export function createConnectionSettings(
  makeRequest: (engine: string) => ConnectionRequest = fetchRequest,
) {
  let root: HTMLElement | null = null;
  let request: ConnectionRequest | null = null;
  let access: Access | null = null;
  let installations: Installation[] = [];
  let mcp: McpServer[] | null = null;
  let busy = false;
  let note: { text: string; failed: boolean } | null = null;
  let draft = { connectionId: "", destination: "slack_channel" as Destination, operation: "" };
  let resource = "";
  let modelProvider = "";

  const usable = () =>
    (access?.connections ?? []).filter(
      (view) =>
        view.identityKind !== "personal_grant" &&
        view.state === "active" &&
        !TRANSPORT_ONLY.has(view.provider),
    );
  const mcpIds = () => new Set((mcp ?? []).map((server) => server.id));
  const managePage = (provider: string) =>
    mcpIds().has(provider) ? "mcp-servers" : "integrations";
  const rulesFor = (connectionId: string) =>
    access?.grants.filter((grant) => grant.connectionId === connectionId) ?? [];

  const connectionRow = (view: Connection) => {
    const status = connectionStatus(view);
    const rules = rulesFor(view.id).length;
    const page = managePage(view.provider);
    const actions =
      view.state === "disconnected"
        ? ""
        : `<div class="row"><a class="btn" href="${pageHref(page)}" data-connections-catalog="${view.id}">Refresh catalog</a><a class="btn" href="${pageHref(page)}" data-connections-test="${view.id}">Test read</a>${button(`disconnect:${view.id}`, "Disconnect", " danger")}</div>`;
    return row(
      esc(view.provider),
      `${ACCOUNT_NAMES[view.identityKind] ?? esc(view.identityKind)}${view.externalInstallationId ? ` · <span class="mono">${esc(view.externalInstallationId)}</span>` : ""}`,
      `<p class="ds-status" role="status" data-connection-status="${view.id}">${esc(status.label)} · ${rules} access rule${rules === 1 ? "" : "s"}</p>${status.next ? `<p class="ds-hint">Next: ${esc(status.next)}</p>` : ""}${actions}`,
      ` data-connection="${view.id}"`,
    );
  };

  const installationRow = (app: Installation) => {
    const name = SOURCE_NAMES[app.source];
    const use =
      app.status === "active" && app.connection === null && app.source !== "slack"
        ? button(`use:${app.source}`, `Use ${name} in Connections`)
        : "";
    return row(
      name,
      `${ACCOUNT_NAMES[app.account.type] ?? esc(app.account.type)}${app.organization?.name ? ` · ${esc(app.organization.name)}` : ""}`,
      `<p class="ds-status" data-installation-status="${app.source}">${esc(installationStatus(app))}</p>${app.detail ? `<p class="ds-hint">Next: ${esc(app.detail)}</p>` : ""}<div class="row"><a class="btn" href="${esc(routeHref({ view: "workspace", page: "integrations" }))}">Manage in Integrations</a>${use}</div>`,
      ` data-installation="${app.source}"`,
    );
  };

  const connectedMarkup = () => {
    const shared = access?.connections ?? [];
    const body =
      installations.map(installationRow).join("") +
      (shared
        .filter((view) => view.identityKind !== "personal_grant")
        .map(connectionRow)
        .join("") ||
        '<p class="sub" data-connections-empty>No shared connections yet. Set one up from Available providers.</p>');
    return (
      heading(
        "connected",
        "Connected services",
        "Workspace identities Paws reads with. A connection on its own exposes no data: each read needs an access rule below.",
      ) + body
    );
  };

  const providersMarkup = () =>
    heading(
      "providers",
      "Available providers",
      "Set up a shared identity where each provider is managed. Browsing this list calls no service.",
    ) +
    PROVIDERS.map((provider) =>
      row(
        provider.name,
        provider.account,
        `<div class="row"><a class="btn" href="${pageHref(provider.page)}" data-provider="${provider.id}">Set up</a></div>`,
      ),
    ).join("") +
    row(
      "Personal accounts",
      "Personal sign-ins",
      '<p class="ds-hint">Personal-only providers are unavailable in the shared channel. Personal account settings come later.</p>',
    );

  const ruleRow = (grant: Grant) =>
    row(
      `<span class="mono">${esc(grant.operation)}</span>`,
      `${esc(DESTINATION_NAMES[grant.destination])} · ${esc(grant.modelProvider)}`,
      `<p class="ds-status"><span class="mono">${esc(grant.resource)}</span>${grant.provider ? ` · ${esc(grant.provider)}` : " · connection gone"}</p><div class="row">${button(`revoke:${grant.id}`, "Remove rule")}</div>`,
      ` data-grant="${grant.id}"`,
    );

  const formMarkup = () => {
    const connections = usable();
    if (connections.length === 0)
      return '<p class="sub">Connect a shared service before adding an access rule.</p>';
    const channel = access?.channel;
    const runner = draft.destination !== "slack_channel";
    const models = runner ? ["runner"] : API_MODELS;
    const model = runner ? "runner" : modelProvider || access?.slackModel.provider || "";
    const option = (value: string, label: string, selected: boolean, disabled = false) =>
      `<option value="${esc(value)}"${selected ? " selected" : ""}${disabled ? " disabled" : ""}>${esc(label)}</option>`;
    return `<form id="connections-form" class="col" novalidate><fieldset class="col"${busy ? " disabled" : ""}><div class="settings-controls"><div class="settings-field"><label for="connections-connection">Connection</label><select id="connections-connection">${option("", "Choose a connection", draft.connectionId === "")}${connections.map((view) => option(view.id, `${view.provider} · ${ACCOUNT_NAMES[view.identityKind]}`, view.id === draft.connectionId)).join("")}</select></div><div class="settings-field"><label for="connections-destination">Where</label><select id="connections-destination">${option("slack_channel", channel ? `Slack channel ${channel.channelId}` : "Slack channel (none approved)", draft.destination === "slack_channel", !channel)}${option("planning", "Planning sessions", draft.destination === "planning")}${option("code", "Coding runs", draft.destination === "code")}</select></div><div class="settings-field"><label for="connections-operation">Read operation</label><input id="connections-operation" type="text" autocomplete="off" placeholder="sentry.list_issues" value="${esc(draft.operation)}"></div><div class="settings-field"><label for="connections-resource">Resource</label><input id="connections-resource" type="text" autocomplete="off" placeholder="One exact project, service or account" value="${esc(resource)}"></div><div class="settings-field"><label for="connections-model">Model that receives the result</label><select id="connections-model"${runner ? " disabled" : ""}>${option("", "Choose a model provider", model === "")}${models.map((value) => option(value, value, value === model)).join("")}</select></div></div><p class="ds-hint">Only reads (get, list, search, read) on one exact resource. Direct messages can't be granted.</p><div class="row"><button class="btn primary" type="submit">Add access rule</button></div></fieldset></form>`;
  };

  const rulesMarkup = () =>
    heading(
      "rules",
      "Access rules",
      "Everything is denied until a rule allows it. Removing a rule stops the next tool request.",
    ) +
    ((access?.grants ?? []).map(ruleRow).join("") ||
      '<p class="sub" data-grants-empty>No access rules. Nobody can read through a connection.</p>') +
    formMarkup();

  const previewMarkup = () =>
    heading(
      "preview",
      "Who can receive what",
      "The same decision Paws makes for each tool request. In the channel, every participant gets the same reads, whoever asks.",
    ) +
    (access?.preview ?? [])
      .map((entry) => {
        const who =
          entry.destination === "slack_channel"
            ? `Everyone in ${access?.channel ? `channel <span class="mono">${esc(access.channel.channelId)}</span>` : "the approved channel"}`
            : DESTINATION_NAMES[entry.destination];
        const limits = `At most ${entry.limits.calls} reads and ${Math.round(entry.limits.answerBytes / 1024)} KB per answer${entry.modelProvider ? ` · sent to ${esc(entry.modelProvider)}` : ""}`;
        const reads = entry.closed
          ? `<p class="ds-hint">${esc(entry.closed)}</p>`
          : entry.allowed.length === 0
            ? '<p class="ds-hint">Nothing. No rule allows a read here.</p>'
            : `<ul class="col">${entry.allowed.map((allow) => `<li><span class="mono">${esc(allow.operation)}</span> on <span class="mono">${esc(allow.resource)}</span></li>`).join("")}</ul>`;
        return row(who, limits, reads, ` data-preview="${entry.destination}"`);
      })
      .join("") +
    row(
      "Direct messages",
      "Not part of this release",
      '<p class="ds-hint">Nothing. DMs keep the current sign-in flow and get no shared reads.</p>',
    );

  const mcpMarkup = () => {
    const intro = heading(
      "mcp",
      "MCP servers in use",
      "MCP servers set up with header values are offered outside access rules. Check what each one exposes.",
    );
    if (!experimentShown("mcpServers"))
      return (
        intro +
        `<p class="sub" data-mcp-prerequisite>MCP servers are off. Turn them on in <a href="${pageHref("experimental")}">Experimental</a> to use MCP connections.</p>`
      );
    if (mcp === null) return intro + '<p class="sub">Loading MCP servers…</p>';
    if (mcp.length === 0) return intro + '<p class="sub">No MCP servers.</p>';
    return (
      intro +
      mcp
        .map((server) => {
          const scoped = server.reference?.confirmed === true;
          const exposure = !server.enabled
            ? "Off"
            : scoped
              ? "Scoped: reads need an access rule"
              : `Legacy: ${server.allowedTools.length} tool${server.allowedTools.length === 1 ? "" : "s"} offered to every agent run${server.slackChannel ? " and the Slack channel" : ""}`;
          return row(
            esc(server.name),
            `<span class="mono">${esc(server.id)}</span>`,
            `<p class="ds-status" data-mcp-exposure="${esc(server.id)}">${esc(exposure)}</p><div class="row"><a class="btn" href="${pageHref("mcp-servers")}">Manage in MCP servers</a></div>`,
          );
        })
        .join("")
    );
  };

  const paint = () => {
    if (!root) return;
    if (!settingsAreEditable()) return renderMarkup(root, "");
    const message = note
      ? `<p class="settings-message${note.failed ? " err" : ""}" role="${note.failed ? "alert" : "status"}">${esc(note.text)}</p>`
      : "";
    renderMarkup(
      root,
      access === null
        ? message
        : `<section class="col">${message}${connectedMarkup()}${providersMarkup()}${rulesMarkup()}${previewMarkup()}${mcpMarkup()}</section>`,
    );
  };

  const read = () => {
    const value = (id: string) => root?.querySelector<HTMLInputElement>(`#${id}`)?.value;
    draft = {
      connectionId: value("connections-connection") ?? draft.connectionId,
      destination: (value("connections-destination") as Destination) ?? draft.destination,
      operation: (value("connections-operation") ?? draft.operation).trim(),
    };
    resource = (value("connections-resource") ?? resource).trim();
    modelProvider = value("connections-model") ?? modelProvider;
  };

  const load = async () => {
    const [listing, next] = await Promise.all([
      request!("GET", CONNECTIONS) as Promise<Listing>,
      request!("GET", ACCESS) as Promise<Access>,
    ]);
    installations = listing.installations;
    access = next;
    if (experimentShown("mcpServers"))
      mcp = ((await request!("GET", MCP)) as { servers: McpServer[] }).servers;
  };

  const run = async (work: () => Promise<string>) => {
    if (!request || busy) return;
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

  const click = (event: Event) => {
    const action = (event.target as Element).closest<HTMLElement>("[data-connections]")?.dataset
      .connections;
    if (!action || busy || !request) return;
    read();
    const [verb, arg = ""] = action.split(":");
    if (verb === "revoke")
      return void run(async () => {
        access = (await request!("DELETE", `${ACCESS}/${arg}`)) as Access;
        return "Access rule removed. The next tool request is denied.";
      });
    if (verb === "use")
      return void run(async () => {
        await request!("POST", `${CONNECTIONS}/installations/${arg}`);
        await load();
        return `${SOURCE_NAMES[arg as Installation["source"]]} is in Connections. Add an access rule to use it.`;
      });
    if (verb === "disconnect") {
      const view = access?.connections.find((entry) => entry.id === arg);
      if (!view) return;
      const rules = rulesFor(arg).length;
      const warning = `Disconnect the shared ${view.provider} credential for the whole workspace? Paws deletes the stored secret, and ${rules} access rule${rules === 1 ? "" : "s"} stop${rules === 1 ? "s" : ""} allowing reads for the Slack channel, planning and coding at once. Reconnecting needs a new credential.`;
      if (!confirm(warning)) return;
      return void run(async () => {
        await request!("DELETE", `${CONNECTIONS}/${arg}`);
        await load();
        return `Disconnected ${view.provider}.`;
      });
    }
  };

  const change = (event: Event) => {
    const target = event.target as HTMLElement;
    if (target.id !== "connections-destination") return;
    read();
    if (draft.destination !== "slack_channel") modelProvider = "";
    paint();
  };

  const submit = (event: Event) => {
    event.preventDefault();
    read();
    const destination = draft.destination;
    void run(async () => {
      access = (await request!("POST", ACCESS, {
        connectionId: draft.connectionId,
        destination,
        operation: draft.operation,
        resource,
        modelProvider:
          destination === "slack_channel"
            ? modelProvider || access?.slackModel.provider || ""
            : "runner",
      })) as Access;
      const added = `Allowed ${draft.operation} on ${resource}.`;
      draft = { ...draft, operation: "" };
      resource = "";
      return added;
    });
  };

  return {
    mount(next: HTMLElement, engine: string | null) {
      if (root === next) return;
      root?.removeEventListener("click", click);
      root?.removeEventListener("change", change);
      root?.removeEventListener("submit", submit);
      root = next;
      request = engine ? makeRequest(engine) : null;
      [access, installations, mcp, busy] = [null, [], null, false];
      root.addEventListener("click", click);
      root.addEventListener("change", change);
      root.addEventListener("submit", submit);
      if (!request || !settingsAreEditable()) return paint();
      note = { text: "Loading connections…", failed: false };
      paint();
      void load()
        .then(() => {
          note = null;
        })
        .catch((error: unknown) => {
          journalCaught(error, "connection-settings.load", null);
          note = { text: error instanceof Error ? error.message : "Could not load.", failed: true };
        })
        .finally(paint);
    },
  };
}
