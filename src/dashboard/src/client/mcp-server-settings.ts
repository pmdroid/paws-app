import { journalCaught } from "../journal";
import { readCsrfToken } from "./csrf";
import { esc } from "./format";
import { renderMarkup } from "./theme";

type Tool = {
  name: string;
  description: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
};
type Server = {
  id: string;
  name: string;
  url: string;
  headerNames: string[];
  allowedTools: string[];
  readOnlyTools: string[];
  slackChannel: boolean;
  enabled: boolean;
  catalog: { tools: Tool[]; fetchedAt: number } | null;
  headers: Record<string, "set" | "notSet">;
  skipped: { tool: string; reason: string }[];
  error?: string;
};
type Header = { name: string; state: "keep" | "replace" | "clear"; value: string };
type Draft = {
  stored: Server | null;
  name: string;
  id: string;
  url: string;
  headers: Header[];
  allowed: Set<string>;
  confirmed: Set<string>;
  slackChannel: boolean;
  enabled: boolean;
};
export type McpRequest = (method: string, path: string, body?: unknown) => Promise<unknown>;

const PATH = "/api/settings/mcp-servers";

function fetchRequest(engine: string): McpRequest {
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
      journalCaught(error, "mcp-server-settings.request.json", null);
      return {};
    });
    if (!response.ok)
      throw new Error(
        typeof data.error === "string" ? data.error : `Request failed (${response.status}).`,
      );
    return data;
  };
}

const kind = (tool: Tool) =>
  tool.readOnlyHint === false || tool.destructiveHint === true
    ? "writes"
    : tool.readOnlyHint === true
      ? "reads"
      : "unknown";
const ANNOTATION = {
  reads: "Read-only",
  writes: "Not read-only, so agents can't get it",
  unknown: "Not annotated",
};
const fetched = (server: Server) =>
  server.catalog
    ? `Tools fetched ${new Date(server.catalog.fetchedAt).toLocaleString("en-US")}`
    : "Tools not fetched";
const check = (id: string, label: string, on: boolean, extra = "", toggle = false) =>
  `<div data-design-primitive><label class="ds-choice"><input id="${id}" type="checkbox"${toggle ? ' role="switch"' : ""}${on ? " checked" : ""}${extra}><span class="ds-choice-mark ${toggle ? "ds-choice-toggle" : "ds-choice-checkbox"}" aria-hidden="true"></span><span class="min-w-0">${label}</span></label></div>`;
const button = (action: string, label: string, extra = "") =>
  `<button class="btn${extra}" type="button" data-mcp="${action}">${label}</button>`;

export function createMcpServerSettings(
  makeRequest: (engine: string) => McpRequest = fetchRequest,
) {
  let root: HTMLElement | null = null;
  let request: McpRequest | null = null;
  let servers: Server[] | null = null;
  let draft: Draft | null = null;
  let removing: string | null = null;
  let busy = false;
  let note: { text: string; failed: boolean } | null = null;

  const open = (server: Server | null): Draft => ({
    stored: server,
    name: server?.name ?? "",
    id: server?.id ?? "",
    url: server?.url ?? "",
    headers: (server?.headerNames ?? ["Authorization"]).map((name) => ({
      name,
      state: "keep",
      value: "",
    })),
    allowed: new Set(server?.allowedTools),
    confirmed: new Set(server?.readOnlyTools),
    slackChannel: server?.slackChannel ?? false,
    enabled: server?.enabled ?? true,
  });
  const storedSet = (header: Header) => draft?.stored?.headers[header.name] === "set";
  const listMarkup = () =>
    (servers ?? [])
      .map((server) => {
        const remove =
          removing === server.id
            ? `<div class="row"><span class="sub min-w-0 flex-1">Remove ${esc(server.name)} and its header values?</span>${button(`confirm-remove:${server.id}`, "Remove", " danger")}${button("cancel-remove", "Keep")}</div>`
            : "";
        return `<div class="card col" data-mcp-server="${server.id}"><div class="row"><h3 class="min-w-0 flex-1">${esc(server.name)}</h3>${button(`edit:${server.id}`, "Edit")}${button(`remove:${server.id}`, "Remove")}</div><p class="sub">${esc(server.url)}</p><p class="sub">${server.allowedTools.length} tool${server.allowedTools.length === 1 ? "" : "s"} allowed · ${fetched(server)}</p>${check(`mcp-slack-${server.id}`, "Use in the Slack channel", server.slackChannel, ` data-mcp-slack="${server.id}"`, true)}${server.error ? `<p class="settings-message err">${esc(server.error)}</p>` : ""}${remove}</div>`;
      })
      .join("") +
    (servers?.length === 0 ? '<p class="sub">No MCP servers yet.</p>' : "") +
    (servers ? `<div class="row">${button("add", "Add MCP server", " primary")}</div>` : "");
  const headerMarkup = (header: Header, index: number) => {
    const set = storedSet(header);
    const status = header.state === "clear" ? "Cleared when you save" : set ? "Set" : "Not set";
    const value =
      header.state === "replace" || (!set && header.state !== "clear")
        ? `<input id="mcp-secret-${index}" type="password" autocomplete="new-password" aria-label="${esc(header.name || "Header")} value" placeholder="Value">`
        : "";
    const actions =
      header.state === "clear"
        ? button(`undo:${index}`, "Undo")
        : set
          ? `${header.state === "keep" ? button(`replace:${index}`, "Replace") : ""}${button(`clear:${index}`, "Clear")}`
          : "";
    return `<div class="row" data-mcp-header="${index}"><input id="mcp-header-${index}" type="text" autocomplete="off" aria-label="Header name" value="${esc(header.name)}"><span class="sub" data-mcp-header-status>${status}</span>${value}${actions}${draft!.headers.length > 1 ? button(`drop:${index}`, "Remove") : ""}</div>`;
  };
  const toolMarkup = (tool: Tool, index: number) => {
    const type = kind(tool);
    const confirmed = draft!.confirmed.has(tool.name);
    const locked = type === "writes" || (type === "unknown" && !confirmed);
    const skipped = draft!.stored?.skipped.find((entry) => entry.tool === tool.name);
    return `<div class="opts" data-mcp-tool="${esc(tool.name)}">${check(`mcp-tool-${index}`, esc(tool.name), draft!.allowed.has(tool.name) && !locked, `${locked ? " disabled" : ""} data-mcp-allow="${index}"`)}<p class="sub">${ANNOTATION[type]}${tool.description ? ` · ${esc(tool.description)}` : ""}</p>${type === "unknown" ? check(`mcp-confirm-${index}`, "I confirm this tool only reads", confirmed, ` data-mcp-confirm="${index}"`) : ""}${skipped ? `<p class="settings-message err">Not offered: ${esc(skipped.reason)}</p>` : ""}</div>`;
  };
  const formMarkup = (d: Draft) => {
    const tools = d.stored?.catalog?.tools;
    return `<form id="mcp-form" class="card col" novalidate><fieldset class="col"${busy ? " disabled" : ""}><h3>${d.stored ? `Edit ${esc(d.stored.name)}` : "Add a server"}</h3><div class="settings-controls"><div class="settings-field"><label for="mcp-name">Name</label><input id="mcp-name" type="text" autocomplete="off" placeholder="Sentry" value="${esc(d.name)}"></div><div class="settings-field"><label for="mcp-id">ID</label><input id="mcp-id" type="text" autocomplete="off" placeholder="sentry" aria-describedby="mcp-id-hint" value="${esc(d.id)}"${d.stored ? " disabled" : ""}><small class="sub" id="mcp-id-hint">2 to 12 lowercase letters. Tool names start with it.</small></div><div class="settings-field"><label for="mcp-url">URL</label><input id="mcp-url" type="url" autocomplete="off" placeholder="https://mcp.sentry.dev/mcp" value="${esc(d.url)}"></div></div><div class="col"><p>Headers</p><p class="sub">Values are stored as secrets and never shown again.</p>${d.headers.map(headerMarkup).join("")}${d.headers.length < 4 ? `<div class="row">${button("add-header", "Add header")}</div>` : ""}</div>${check("mcp-slack", "Use in the Slack channel", d.slackChannel, "", true)}<div class="col"><div class="row"><p class="min-w-0 flex-1">Tools${d.stored ? ` <span class="sub">· ${fetched(d.stored)}</span>` : ""}</p>${button("fetch", "Fetch tools")}</div>${tools ? tools.map(toolMarkup).join("") || '<p class="sub">The server lists no tools.</p>' : '<p class="sub">Fetch tools to choose which ones agents may use.</p>'}</div><div class="row">${button("cancel", "Cancel")}<button class="btn primary" type="submit">Save</button></div></fieldset></form>`;
  };
  const paint = () => {
    if (!root) return;
    const message = note
      ? `<p class="settings-message${note.failed ? " err" : ""}" role="${note.failed ? "alert" : "status"}">${esc(note.text)}</p>`
      : "";
    renderMarkup(
      root,
      `<section class="col">${draft ? formMarkup(draft) : listMarkup()}${message}</section>`,
    );
    draft?.headers.forEach((header, index) => {
      const input = root!.querySelector<HTMLInputElement>(`#mcp-secret-${index}`);
      if (input) input.value = header.value;
    });
  };
  const read = () => {
    if (!draft || !root) return;
    const value = (id: string) => root!.querySelector<HTMLInputElement>(`#${id}`)?.value;
    draft.name = value("mcp-name") ?? draft.name;
    draft.id = value("mcp-id") ?? draft.id;
    draft.url = value("mcp-url") ?? draft.url;
    draft.headers.forEach((header, index) => {
      header.name = (value(`mcp-header-${index}`) ?? header.name).trim();
      header.value = value(`mcp-secret-${index}`) ?? "";
    });
  };
  const replace = (server: Server) => {
    servers = servers?.some((entry) => entry.id === server.id)
      ? servers.map((entry) => (entry.id === server.id ? server : entry))
      : [...(servers ?? []), server];
  };
  const run = async (work: () => Promise<string>) => {
    if (!request || busy) return;
    busy = true;
    note = { text: "Saving…", failed: false };
    paint();
    try {
      note = { text: await work(), failed: false };
    } catch (error) {
      journalCaught(error, "mcp-server-settings.run", null);
      note = { text: error instanceof Error ? error.message : "Try again.", failed: true };
    }
    busy = false;
    paint();
  };
  const payload = (d: Draft) => ({
    name: d.name,
    url: d.url,
    headerNames: d.headers.map((header) => header.name),
    headers: Object.fromEntries(
      d.headers.flatMap((header) =>
        header.state === "clear"
          ? [[header.name, ""]]
          : header.value.trim() !== ""
            ? [[header.name, header.value]]
            : [],
      ),
    ),
    allowedTools: [...d.allowed],
    readOnlyTools: [...d.confirmed],
    slackChannel: d.slackChannel,
    enabled: d.enabled,
  });
  const save = async (fetchOnly: boolean) => {
    const d = draft!;
    if (!/^[a-z]{2,12}$/.test(d.id)) throw new Error("The ID must be 2 to 12 lowercase letters.");
    if (!d.stored && servers?.some((server) => server.id === d.id))
      throw new Error(`An MCP server with the ID ${d.id} exists.`);
    const body = payload(d);
    const unchanged =
      d.stored !== null &&
      d.stored.url === d.url &&
      d.stored.headerNames.join("\n") === body.headerNames.join("\n") &&
      Object.keys(body.headers).length === 0;
    const server = (
      fetchOnly && unchanged
        ? await request!("POST", `${PATH}/${d.id}/refresh`)
        : await request!("PUT", `${PATH}/${d.id}`, body)
    ) as Server;
    replace(server);
    if (fetchOnly) {
      if (unchanged) d.stored = server;
      else draft = { ...open(server), allowed: d.allowed, confirmed: d.confirmed };
    } else draft = null;
    if (server.error) throw new Error(server.error);
    return fetchOnly
      ? `Fetched ${server.catalog?.tools.length ?? 0} tools${unchanged ? "" : " and saved the server"}.`
      : `Saved ${server.name}.`;
  };
  const click = (event: Event) => {
    const action = (event.target as Element).closest<HTMLElement>("[data-mcp]")?.dataset.mcp;
    if (!action || busy) return;
    read();
    const [verb, arg = ""] = action.split(":");
    const index = Number(arg);
    const header = arg === "" ? undefined : draft?.headers[index];
    note = null;
    if (verb === "add") draft = open(null);
    else if (verb === "edit") draft = open(servers?.find((server) => server.id === arg) ?? null);
    else if (verb === "cancel") draft = null;
    else if (verb === "remove") removing = arg;
    else if (verb === "cancel-remove") removing = null;
    else if (verb === "confirm-remove")
      return void run(async () => {
        await request!("DELETE", `${PATH}/${arg}`);
        servers = servers?.filter((server) => server.id !== arg) ?? null;
        removing = null;
        return "MCP server removed.";
      });
    else if (verb === "fetch") return void run(() => save(true));
    else if (verb === "add-header") draft?.headers.push({ name: "", state: "keep", value: "" });
    else if (verb === "drop") draft?.headers.splice(index, 1);
    else if (header)
      header.state = verb === "replace" ? "replace" : verb === "clear" ? "clear" : "keep";
    if (header && verb !== "replace") header.value = "";
    paint();
    if (verb === "replace") root?.querySelector<HTMLElement>(`#mcp-secret-${index}`)?.focus();
  };
  const change = (event: Event) => {
    const input = event.target as HTMLInputElement;
    const slack = input.dataset.mcpSlack;
    if (slack) {
      const server = servers?.find((entry) => entry.id === slack);
      if (!server) return;
      return void run(async () => {
        const body = { ...payload(open(server)), slackChannel: input.checked };
        replace((await request!("PUT", `${PATH}/${slack}`, body)) as Server);
        return `${server.name} ${input.checked ? "can" : "can't"} be used in the Slack channel.`;
      });
    }
    if (!draft) return;
    const tools = draft.stored?.catalog?.tools ?? [];
    const tool = tools[Number(input.dataset.mcpAllow ?? input.dataset.mcpConfirm)];
    if (input.id === "mcp-slack") draft.slackChannel = input.checked;
    else if (tool && input.dataset.mcpAllow !== undefined) {
      if (input.checked && kind(tool) !== "writes") draft.allowed.add(tool.name);
      else draft.allowed.delete(tool.name);
    } else if (tool && input.dataset.mcpConfirm !== undefined) {
      if (input.checked) draft.confirmed.add(tool.name);
      else [draft.confirmed, draft.allowed].forEach((set) => set.delete(tool.name));
      read();
      paint();
    }
  };
  const submit = (event: Event) => {
    event.preventDefault();
    read();
    void run(() => save(false));
  };
  return {
    mount(next: HTMLElement, engine: string | null) {
      if (root === next) return;
      root?.removeEventListener("click", click);
      root?.removeEventListener("change", change);
      root?.removeEventListener("submit", submit);
      root = next;
      request = engine ? makeRequest(engine) : null;
      [servers, draft, removing, busy, note] = [null, null, null, false, null];
      root.addEventListener("click", click);
      root.addEventListener("change", change);
      root.addEventListener("submit", submit);
      if (!request) return paint();
      note = { text: "Loading MCP servers…", failed: false };
      paint();
      void request("GET", PATH)
        .then((data) => {
          servers = (data as { servers: Server[] }).servers;
          note = null;
        })
        .catch((error: unknown) => {
          journalCaught(error, "mcp-server-settings.load", null);
          note = { text: error instanceof Error ? error.message : "Could not load.", failed: true };
        })
        .finally(paint);
    },
  };
}
