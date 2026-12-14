import { journalCaught } from "../journal";
import { readCsrfToken } from "./csrf";
import { esc } from "./format";
import { routeHref } from "./route";
import { settingsAreEditable } from "./settings-pages";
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
type Installation = {
  source: string;
  status: string;
  detail: string | null;
  organization: { name: string | null } | null;
  account: { type: string };
  connection: Connection | null;
};
type Read = { operation: string; resource: string };
type Grant = Read & {
  id: string;
  connectionId: string;
  destination: string;
  channelId: string | null;
  modelProvider: string;
};
type Preview = {
  destination: string;
  available: (Read & { connectionId: string })[];
  waiting: (Read & { connectionId: string; reason: string })[];
};
type Limit = { calls: number; answerBytes: number };
type Server = {
  id: string;
  name: string;
  enabled: boolean;
  allowedTools: string[];
  slackChannel: boolean;
  reference: { eligible: boolean; reason: string | null };
  scoped: {
    connectionId: string;
    tools: string[];
    resourceArgument: string;
    catalog: string[] | null;
    catalogError: string | null;
    readTest: { ok: boolean; tool: string; detail: string } | null;
  } | null;
};
type Decision = {
  id: string;
  actor: string;
  operation: string;
  surface: string;
  decision: string;
  reason: string | null;
  createdAt: number;
};
type Access = {
  connections: Connection[];
  installations: Installation[];
  channel: { teamId: string; channelId: string } | null;
  grants: Grant[];
  preview: Preview[];
  limits: { defaults: Record<string, Limit>; saved: Record<string, Partial<Limit>> };
  mcp: { legacyOn: boolean; scopedOn: boolean; servers: Server[] };
  activity: Decision[];
};
export type ConnectionRequest = (method: string, path: string, body?: unknown) => Promise<unknown>;

const CONNECTIONS = "/api/settings/connections";
const ACCESS = `${CONNECTIONS}/access`;
const MCP = "/api/settings/mcp-servers";
const WHERE: Record<string, string> = {
  slack_channel: "Approved Slack channel",
  planning: "Planning sessions",
  code: "Coding runs",
};
const MODELS: Record<string, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  openrouter: "OpenRouter",
};
const APPS: Record<string, string> = { linear: "Linear", github: "GitHub", slack: "Slack" };
const ACCOUNT: Record<string, string> = {
  linear_app: "Linear app",
  github_app_installation: "GitHub App installation",
  slack_bot: "Slack bot",
};
const SENTRY_REGIONS = ["https://us.sentry.io", "https://de.sentry.io"];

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
  if (view.state === "disconnected") return { label: "Disconnected", next: "Connect it again" };
  if (view.state === "expired") return { label: "Expired", next: "Refresh or reconnect it" };
  if (view.state === "unverified")
    return { label: "Not verified", next: "Check it in Integrations" };
  if (view.state !== "active" || view.health === "failing")
    return { label: "Failed", next: view.failure ?? "Reconnect it" };
  return { label: view.health === "ok" ? "Active · last read passed" : "Active", next: null };
}

const isApp = (view: Connection) =>
  view.identityKind === "app_installation" && view.provider in APPS;
const identity = (view: Connection) =>
  `${view.provider} · ${view.externalInstallationId ?? new URL(view.endpoint).host} · …${view.id.slice(-6)}`;
const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;
const link = (page: "integrations" | "mcp-servers" | "experimental", label: string) =>
  `<a class="btn" href="${esc(routeHref({ view: "workspace", page }))}">${label}</a>`;
const button = (action: string, label: string, kind = "") =>
  `<button class="btn${kind}" type="button" id="connections-action-${esc(action.replace(/[^a-zA-Z0-9-]/g, "-"))}" data-connections="${esc(action)}">${esc(label)}</button>`;
const row = (label: string, hint: string, right: string, attrs = "") =>
  `<div class="ds-setting"${attrs}><div><span>${label}</span>${hint ? `<p class="ds-hint">${hint}</p>` : ""}</div><div class="ds-controls">${right}</div></div>`;
const heading = (id: string, title: string, hint: string) =>
  `<h2 class="ds-settings-section" id="connections-${id}" tabindex="-1">${title}</h2><p class="ds-hint">${hint}</p>`;
const option = (value: string, label: string, selected: boolean) =>
  `<option value="${esc(value)}"${selected ? " selected" : ""}>${esc(label)}</option>`;
const reads = (list: Read[]) =>
  `<ul class="col">${list.map((r) => `<li><span class="mono">${esc(r.operation)}</span> on <span class="mono">${esc(r.resource)}</span></li>`).join("")}</ul>`;
const actions = (...items: string[]) => `<div class="row">${items.join("")}</div>`;
const words = (value: string) =>
  value
    .split(/[\s,]+/)
    .map((item) => item.trim())
    .filter(Boolean);

export function createConnectionSettings(
  makeRequest: (engine: string) => ConnectionRequest = fetchRequest,
) {
  let root: HTMLElement | null = null;
  let request: ConnectionRequest | null = null;
  let access: Access | null = null;
  let busy = false;
  let generation = 0;
  let note: { text: string; failed: boolean } | null = null;
  let draft: Record<string, string> = { destination: "planning" };
  let checks: Record<string, boolean> = {};
  let aws: { externalId: string; template: unknown } | null = null;

  const rules = (id: string) =>
    access?.grants.filter((grant) => grant.connectionId === id).length ?? 0;
  const named = (id: string) => access?.connections.find((view) => view.id === id);
  const label = (id: string) => {
    const view = named(id);
    return view ? identity(view) : "connection gone";
  };
  const shared = () =>
    (access?.connections ?? []).filter((view) => view.identityKind !== "personal_grant");
  const input = (id: string, type = "text", attrs = "") =>
    `<input id="connections-${id}" type="${type}" autocomplete="off" value="${type === "password" ? "" : esc(draft[id] ?? "")}"${attrs}>`;
  const checkbox = (id: string, text: string) =>
    `<label class="row"><input id="connections-${id}" type="checkbox"${checks[id] ? " checked" : ""}> ${text}</label>`;
  const field = (id: string, text: string, hint: string, control: string) =>
    row(`<label for="connections-${id}">${text}</label>`, hint, control);
  const form = (id: string, body: string, submit: string) =>
    `<form id="connections-${id}-form" data-form="${id}" class="col" novalidate><fieldset class="col"${busy ? " disabled" : ""}>${body}${actions(`<button class="btn primary" type="submit">${submit}</button>`)}</fieldset></form>`;

  const installationRow = (app: Installation) => {
    const name = APPS[app.source] ?? app.source;
    const org = app.organization?.name ? ` · ${esc(app.organization.name)}` : "";
    const linked = app.connection !== null && app.connection.state !== "disconnected";
    const status =
      app.status === "active"
        ? linked
          ? "Installed · used for shared reads"
          : "Installed · not used for shared reads"
        : `Installed app ${app.status}${app.detail ? `: ${app.detail}` : ""}`;
    const use =
      app.status === "active" && !linked
        ? button(`reference:${app.source}`, "Use for shared reads", " primary")
        : "";
    return row(
      `${esc(name)}${org}`,
      esc(ACCOUNT[app.account.type] ?? app.account.type),
      `<p class="ds-status" data-installation="${esc(app.source)}">${esc(status)}</p>${actions(use, link("integrations", "Manage in Integrations"))}`,
    );
  };

  const connectionRow = (view: Connection) => {
    const status = connectionStatus(view);
    return row(
      esc(identity(view)),
      esc(view.identityKind.replace("_", " ")),
      `<p class="ds-status" data-connection-status="${view.id}">${esc(status.label)} · ${plural(rules(view.id), "access rule")}</p>${status.next ? `<p class="ds-hint">Next: ${esc(status.next)}</p>` : ""}${view.state === "disconnected" ? "" : actions(button(`disconnect:${view.id}`, "Disconnect", " danger"))}`,
      ` data-connection="${view.id}"`,
    );
  };

  const setupMarkup = () => {
    const sentry = form(
      "sentry",
      field(
        "sentry-region",
        "Region",
        "",
        `<select id="connections-sentry-region">${SENTRY_REGIONS.map((r) => option(r, new URL(r).host, r === draft["sentry-region"])).join("")}</select>`,
      ) +
        field("sentry-organization", "Organization slug", "", input("sentry-organization")) +
        field(
          "sentry-projects",
          "Project IDs",
          "Up to 20, separated by commas",
          input("sentry-projects"),
        ) +
        field(
          "sentry-token",
          "Service account token",
          "Leave empty to install the Sentry app instead",
          input("sentry-token", "password"),
        ),
      "Connect Sentry",
    );
    const role = aws
      ? `<p class="ds-hint">Create the role with external ID <span class="mono" data-aws-external-id>${esc(aws.externalId)}</span> and this template, then enter it below.</p><textarea readonly rows="6" class="mono" aria-label="AWS role template">${esc(JSON.stringify(aws.template, null, 2))}</textarea>` +
        form(
          "aws",
          field("aws-role", "Role ARN", "", input("aws-role")) +
            field("aws-account", "Account ID", "", input("aws-account")) +
            field("aws-region", "Region", "", input("aws-region")) +
            field("aws-groups", "Log groups", "Separated by commas", input("aws-groups")) +
            field(
              "aws-namespaces",
              "Metric namespaces",
              "Separated by commas",
              input("aws-namespaces"),
            ),
          "Connect AWS role",
        )
      : actions(button("aws-setup", "Start AWS setup"));
    const block = (id: string, title: string, hint: string, body: string) =>
      `<details id="connections-setup-${id}" class="col"><summary>${title}</summary><p class="ds-hint">${hint}</p>${body}</details>`;
    return (
      block(
        "sentry",
        "Sentry",
        "A workspace service account token or the Sentry app, named per organization.",
        sentry,
      ) +
      block(
        "aws",
        "AWS",
        "A read-only role Paws assumes with an external ID. Paws checks it with STS.",
        role,
      ) +
      row("MCP server", "Confirm a server for scoped reads under MCP servers below.", "") +
      row("Datadog", "Not available in this release.", "") +
      row(
        "Personal accounts",
        "A personal-only account can't serve shared reads, so it isn't offered here.",
        "",
      )
    );
  };

  const ruleRow = (grant: Grant) => {
    const where =
      grant.destination === "slack_channel"
        ? `Slack channel ${esc(grant.channelId ?? "")}${grant.channelId === access?.channel?.channelId ? "" : " (no longer approved)"} · ${esc(MODELS[grant.modelProvider] ?? grant.modelProvider)}`
        : WHERE[grant.destination];
    return row(
      reads([grant]),
      `${where} · ${esc(label(grant.connectionId))}`,
      actions(button(`revoke:${grant.id}`, "Remove rule")),
      ` data-grant="${grant.id}"`,
    );
  };

  const ruleForm = () => {
    const usable = shared().filter((view) => view.state === "active" && view.provider !== "slack");
    if (usable.length === 0)
      return '<p class="sub">Connect a shared service before adding a rule.</p>';
    const places = Object.entries(WHERE).filter(
      ([id]) => id !== "slack_channel" || access?.channel,
    );
    const destinations = places
      .map(([id, name]) =>
        option(
          id,
          id === "slack_channel" ? `${name} ${access!.channel!.channelId}` : name,
          id === draft.destination,
        ),
      )
      .join("");
    const connections =
      option("", "Choose a connection", !draft.connection) +
      usable.map((v) => option(v.id, identity(v), v.id === draft.connection)).join("");
    const models =
      option("", "Choose a model", !draft.model) +
      Object.entries(MODELS)
        .map(([id, name]) => option(id, name, id === draft.model))
        .join("");
    return form(
      "rule",
      field(
        "connection",
        "Connection",
        "",
        `<select id="connections-connection">${connections}</select>`,
      ) +
        field(
          "destination",
          "Where",
          access?.channel ? "" : "Approve a Slack channel to add channel rules",
          `<select id="connections-destination">${destinations}</select>`,
        ) +
        field(
          "model",
          "Model destination",
          "Slack channel rules only: the API model that may receive the data",
          `<select id="connections-model">${models}</select>`,
        ) +
        field(
          "operation",
          "Read operation",
          "get, list, search or read, such as sentry.list_issues",
          input("operation"),
        ) +
        field("resource", "Resource", "One exact project, service or account", input("resource")),
      "Add access rule",
    );
  };

  const limitsForm = () =>
    form(
      "limits",
      Object.entries(WHERE)
        .map(([id, name]) => {
          const max = access!.limits.defaults[id]!;
          const saved = access!.limits.saved[id] ?? {};
          const box = (key: keyof Limit, text: string) => {
            const fieldId = `limit-${id}-${key}`;
            draft[fieldId] ??= String(saved[key] ?? max[key]);
            return `<label class="row">${text} ${input(fieldId, "number", ` min="1" max="${max[key]}"`)}</label>`;
          };
          return row(
            name,
            `At most ${max.calls} reads and ${max.answerBytes} bytes per read result`,
            box("calls", "Reads per request") + box("answerBytes", "Bytes per read result"),
            ` data-limit="${id}"`,
          );
        })
        .join(""),
      "Save limits",
    );

  const previewRow = (entry: Preview) => {
    const waiting = entry.waiting.length
      ? `<p class="ds-hint">Allowed but not offered yet:</p><ul class="col">${entry.waiting.map((r) => `<li><span class="mono">${esc(r.operation)}</span> on <span class="mono">${esc(r.resource)}</span> · ${esc(label(r.connectionId))}: ${esc(r.reason)}</li>`).join("")}</ul>`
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

  const channelPreview = () => {
    const channel = access!.channel;
    if (!channel)
      return row(
        WHERE.slack_channel!,
        "Everyone in the channel",
        '<p class="ds-hint" data-preview="slack_channel">No channel is approved, so nobody there can receive data.</p>',
      );
    const saved = access!.grants.filter(
      (grant) => grant.destination === "slack_channel" && grant.channelId === channel.channelId,
    );
    return row(
      `${WHERE.slack_channel} ${esc(channel.channelId)}`,
      "Everyone in the channel gets the same reads. A linked Paws account adds nothing.",
      `<p class="ds-hint" data-preview="slack_channel">Nothing yet. Channel chat doesn't use connection reads, so ${plural(saved.length, "saved rule")} ${saved.length === 1 ? "waits" : "wait"} until it does.</p>${saved.length ? reads(saved) : ""}`,
    );
  };

  const serverRow = (server: Server) => {
    const mcp = access!.mcp;
    const legacy = mcp.legacyOn && server.enabled && server.allowedTools.length > 0;
    const exposure = legacy
      ? `Without any rule, ${plural(server.allowedTools.length, "tool")} reach coding runs, planning sessions and Slack DMs${server.slackChannel ? ", and the Slack channel" : ""}.`
      : "No legacy exposure: the server is off or allows no tools.";
    const scoped = server.scoped;
    let body = "";
    if (!mcp.scopedOn) body = '<p class="ds-hint">Scoped MCP connections are off.</p>';
    else if (scoped) {
      const catalog = scoped.catalogError
        ? `Tool list failed: ${scoped.catalogError}`
        : scoped.catalog
          ? `Tool list has ${plural(scoped.catalog.length, "tool")}`
          : "Tool list not fetched";
      const test = scoped.readTest
        ? `Read test of ${scoped.readTest.tool} ${scoped.readTest.ok ? "passed" : "failed"}`
        : "No read test yet";
      const tools = scoped.tools
        .map((tool) => option(tool, tool, tool === draft[`test-${server.id}`]))
        .join("");
      body =
        `<p class="ds-status" data-scoped="${esc(server.id)}">Scoped through ${esc(label(scoped.connectionId))} · ${esc(catalog)} · ${esc(test)}</p>` +
        actions(button(`refresh:${server.id}`, "Refresh catalog")) +
        form(
          `test-${server.id}`,
          field(
            `test-${server.id}`,
            "Tool",
            "",
            `<select id="connections-test-${esc(server.id)}">${tools}</select>`,
          ) +
            field(
              `resource-${server.id}`,
              esc(scoped.resourceArgument),
              "The one resource to read",
              input(`resource-${server.id}`),
            ),
          "Test read",
        );
    } else if (!server.reference.eligible)
      body = `<p class="ds-hint">Can't be used for scoped reads: ${esc(server.reference.reason ?? "")}</p>`;
    else {
      const id = server.id;
      body = `<details id="connections-confirm-${esc(id)}" class="col"><summary>Use for scoped reads</summary>${form(
        `confirm-${id}`,
        field(
          `token-${id}`,
          "Workspace credential",
          "Stored sealed. Leave empty when using an OAuth client under Advanced.",
          input(`token-${id}`, "password"),
        ) +
          field(
            `argument-${id}`,
            "Resource argument",
            "The tool argument that names the resource",
            input(`argument-${id}`),
          ) +
          checkbox(`own-${id}`, "The workspace owns this credential") +
          checkbox(`policy-${id}`, "Each rule names one exact resource in that argument") +
          `<details id="connections-advanced-${esc(id)}" class="col"><summary>Advanced</summary>` +
          checkbox(`plain-${id}`, "Send the credential header without Bearer") +
          field(
            `issuer-${id}`,
            "OAuth issuer",
            "Only for servers that advertise machine grants",
            input(`issuer-${id}`),
          ) +
          field(`client-${id}`, "Client ID", "", input(`client-${id}`)) +
          field(`scope-${id}`, "Scope", "", input(`scope-${id}`)) +
          field(`secret-${id}`, "Client secret", "", input(`secret-${id}`, "password")) +
          "</details>",
        "Confirm server",
      )}</details>`;
    }
    return row(
      esc(server.name),
      esc(server.id),
      `<p class="ds-hint" data-mcp-exposure="${esc(server.id)}">${esc(exposure)}</p>${body}`,
      ` data-server="${esc(server.id)}"`,
    );
  };

  const mcpMarkup = () => {
    const mcp = access!.mcp;
    if (!mcp.legacyOn)
      return `<p class="ds-hint" data-mcp-prerequisite>MCP servers are off. Turn them on to connect an MCP server.</p>${actions(link("experimental", "Experimental"))}`;
    return (
      (mcp.servers.map(serverRow).join("") || '<p class="sub">No MCP servers.</p>') +
      actions(link("mcp-servers", "Manage in MCP servers"))
    );
  };

  const activityMarkup = () =>
    access!.activity.length
      ? `<ul class="col" data-activity>${access!.activity
          .map(
            (entry) =>
              `<li><span class="mono">${esc(new Date(entry.createdAt).toISOString().slice(0, 16).replace("T", " "))}</span> · ${esc(entry.decision === "allow" ? "Allowed" : "Denied")} <span class="mono">${esc(entry.operation)}</span> for ${esc(entry.actor)} in ${esc(WHERE[entry.surface] ?? entry.surface)}${entry.reason ? ` · ${esc(entry.reason)}` : ""}</li>`,
          )
          .join("")}</ul>`
      : '<p class="sub" data-activity>No reads yet.</p>';

  const paint = () => {
    if (!root) return;
    if (!settingsAreEditable()) return renderMarkup(root, "");
    const message = note
      ? `<p class="settings-message${note.failed ? " err" : ""}" role="${note.failed ? "alert" : "status"}">${esc(note.text)}</p>`
      : "";
    if (access === null) return renderMarkup(root, message);
    renderMarkup(
      root,
      `<section class="col">${message}` +
        heading(
          "apps",
          "Installed apps",
          "Apps installed for the whole workspace. Managing the app stays in Integrations.",
        ) +
        (access.installations.map(installationRow).join("") ||
          '<p class="sub">No apps installed.</p>') +
        heading(
          "services",
          "Connected services",
          "A connection exposes no data on its own: each read needs an access rule.",
        ) +
        (shared().map(connectionRow).join("") || '<p class="sub">No shared connections yet.</p>') +
        heading("add", "Add a shared service", "Each connection belongs to this workspace only.") +
        setupMarkup() +
        heading(
          "rules",
          "Access rules",
          "Everything is denied until a rule allows it. DMs are outside this release.",
        ) +
        (access.grants.map(ruleRow).join("") ||
          '<p class="sub" data-grants-empty>No access rules. Nobody can read through a connection.</p>') +
        ruleForm() +
        heading("limits", "Disclosure limits", "Per request. Lower than the defaults only.") +
        limitsForm() +
        heading("preview", "Who can receive what", "What Paws offers each destination now.") +
        access.preview.map(previewRow).join("") +
        channelPreview() +
        heading(
          "mcp",
          "MCP servers",
          "Legacy servers reach agents without access rules. Scoped servers need a rule for each read.",
        ) +
        mcpMarkup() +
        heading(
          "activity",
          "Recent access decisions",
          "The last 50 reads Paws allowed or denied.",
        ) +
        activityMarkup() +
        "</section>",
    );
  };

  const read = () => {
    for (const element of root?.querySelectorAll<HTMLInputElement>(
      "input[id^=connections-], select[id^=connections-]",
    ) ?? []) {
      const key = element.id.slice("connections-".length);
      if (element.type === "checkbox") checks[key] = element.checked;
      else draft[key] = element.value.trim();
    }
  };

  const load = async () => {
    const mine = generation;
    const next = (await request!("GET", ACCESS)) as Access;
    if (mine === generation) access = next;
  };

  const run = async (work: () => Promise<string>, focus: string) => {
    const mine = generation;
    busy = true;
    note = { text: "Saving…", failed: false };
    paint();
    try {
      const text = await work();
      if (mine !== generation) return;
      note = { text, failed: false };
    } catch (error) {
      journalCaught(error, "connection-settings.run", null);
      if (mine !== generation) return;
      note = { text: error instanceof Error ? error.message : "Try again.", failed: true };
    }
    busy = false;
    paint();
    const active = document.activeElement;
    if (root && (!active || active === document.body || !root.contains(active)))
      root.querySelector<HTMLElement>(focus)?.focus();
  };

  const disconnectWarning = (view: Connection) => {
    const effect = isApp(view)
      ? `Paws stops using the installed ${APPS[view.provider]} app for shared reads. The app stays installed and keeps serving its existing work; you can use it for shared reads again later.`
      : "Paws deletes the stored credential. Connecting again needs a new one.";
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
        return "Access rule removed. The next read through it is denied.";
      }, "#connections-rules");
    if (verb === "reference")
      return void run(async () => {
        await send("POST", `${CONNECTIONS}/installations/${arg}`, {});
        await load();
        return `${APPS[arg]} can now serve shared reads once a rule allows them.`;
      }, "#connections-services");
    if (verb === "refresh")
      return void run(async () => {
        await send("POST", `${MCP}/${arg}/connection/refresh`, {});
        await load();
        return "Tool list refreshed.";
      }, "#connections-mcp");
    if (verb === "aws-setup")
      return void run(async () => {
        aws = (await send("POST", "/api/settings/aws/setup", {})) as typeof aws;
        return "AWS setup started.";
      }, "#connections-setup-aws summary");
    const view = named(arg);
    if (verb !== "disconnect" || !view || !confirm(disconnectWarning(view))) return;
    void run(async () => {
      await send("DELETE", `${CONNECTIONS}/${arg}`);
      await load();
      return `Disconnected ${identity(view)}.`;
    }, "#connections-services");
  };

  const submitters: Record<string, (send: ConnectionRequest, id: string) => Promise<string>> = {
    async rule(send) {
      access = (await send("POST", ACCESS, {
        connectionId: draft.connection ?? "",
        destination: draft.destination,
        operation: draft.operation ?? "",
        resource: draft.resource ?? "",
        ...(draft.destination === "slack_channel" ? { modelProvider: draft.model ?? "" } : {}),
      })) as Access;
      draft = { ...draft, operation: "", resource: "" };
      return "Access rule added.";
    },
    async limits(send) {
      const body = Object.fromEntries(
        Object.keys(WHERE).map((id) => [
          id,
          {
            calls: Number(draft[`limit-${id}-calls`]),
            answerBytes: Number(draft[`limit-${id}-answerBytes`]),
          },
        ]),
      );
      access = (await send("PUT", `${ACCESS}/limits`, body)) as Access;
      return "Disclosure limits saved.";
    },
    async sentry(send) {
      const scope = {
        region: draft["sentry-region"] || SENTRY_REGIONS[0],
        organization: draft["sentry-organization"] ?? "",
        projects: words(draft["sentry-projects"] ?? ""),
      };
      const token = draft["sentry-token"] ?? "";
      if (token === "") {
        const { url } = (await send("POST", "/api/workspaces/sentry/install", scope)) as {
          url: string;
        };
        window.location.assign(url);
        return "Opening Sentry…";
      }
      await send("POST", "/api/workspaces/sentry/service-account", { ...scope, token });
      await load();
      return "Sentry connected.";
    },
    async aws(send) {
      await send("POST", "/api/settings/aws", {
        roleArn: draft["aws-role"] ?? "",
        accountId: draft["aws-account"] ?? "",
        region: draft["aws-region"] ?? "",
        logGroups: words(draft["aws-groups"] ?? ""),
        namespaces: words(draft["aws-namespaces"] ?? ""),
      });
      aws = null;
      await load();
      return "AWS role connected.";
    },
    async confirm(send, id) {
      const secret = draft[`secret-${id}`] ?? "";
      const machine = secret !== "";
      await send("PUT", `${MCP}/${id}/connection`, {
        scheme: machine ? "client_credentials" : checks[`plain-${id}`] ? "plain" : "bearer",
        confirmOwnership: checks[`own-${id}`] === true,
        confirmResourcePolicy: checks[`policy-${id}`] === true,
        resourceArgument: draft[`argument-${id}`] ?? "",
        ...(machine
          ? {
              issuer: draft[`issuer-${id}`] ?? "",
              clientId: draft[`client-${id}`] ?? "",
              scope: draft[`scope-${id}`] || null,
              clientSecret: secret,
            }
          : { accessToken: draft[`token-${id}`] ?? "" }),
      });
      await load();
      return "MCP server confirmed for scoped reads.";
    },
    async test(send, id) {
      const scoped = access?.mcp.servers.find((server) => server.id === id)?.scoped;
      const result = (await send("POST", `${MCP}/${id}/connection/test`, {
        tool: draft[`test-${id}`] ?? scoped?.tools[0] ?? "",
        arguments: { [scoped?.resourceArgument ?? "resource"]: draft[`resource-${id}`] ?? "" },
      })) as { readTest?: { ok: boolean; detail: string } };
      await load();
      if (!result.readTest?.ok) throw new Error(result.readTest?.detail ?? "The read test failed.");
      return "Read test passed.";
    },
  };

  const submit = (event: Event) => {
    event.preventDefault();
    const name = (event.target as HTMLElement).dataset.form ?? "";
    const [kind = "", ...rest] = name.split("-");
    const handler = submitters[kind];
    if (!request || busy || !handler) return;
    read();
    const send = request;
    void run(() => handler(send, rest.join("-")), `#connections-${name}-form button[type=submit]`);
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
      generation += 1;
      request = engine ? makeRequest(engine) : null;
      [access, busy, aws, checks] = [null, false, null, {}];
      if (!request || !settingsAreEditable()) return paint();
      note = { text: "Loading connections…", failed: false };
      paint();
      const mine = generation;
      void load()
        .then(() => {
          if (mine === generation) note = null;
        })
        .catch((error: unknown) => {
          journalCaught(error, "connection-settings.load", null);
          if (mine === generation)
            note = {
              text: error instanceof Error ? error.message : "Could not load.",
              failed: true,
            };
        })
        .finally(() => {
          if (mine === generation) paint();
        });
    },
  };
}
