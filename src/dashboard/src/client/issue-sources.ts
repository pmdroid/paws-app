import { journalCaught } from "../journal";
import { readCsrfToken } from "./csrf";
import { esc } from "./format";
import { renderMarkup } from "./theme";

type SourceState = "disconnected" | "connecting" | "connected";

export type IssueSource = {
  source: string;
  label: string;
  state: SourceState;
  account: { id: string; name: string | null } | null;
  connectedAt: number | null;
  webhookPath: string | null;
  webhookUrl: string | null;
  settings: {
    schema: boolean | Record<string, unknown>;
    values: Record<string, unknown>;
    secretsSet: string[];
    problem: string | null;
  };
};

type IssueSourcesView = {
  error?: string;
  notice?: { text: string; failed: boolean } | null;
  formErrors?: Readonly<Record<string, string>>;
  busy?: boolean;
};

type Field = {
  name: string;
  label: string;
  help: string;
  required: boolean;
  kind: "text" | "secret" | "boolean" | "number" | "integer" | "choice";
  choices: string[];
};

const PATH = "/api/settings/issue-sources";

const STATE: Record<SourceState, [string, string]> = {
  connected: [
    '<circle cx="7" cy="7" r="6" fill="currentColor" stroke="none"></circle><path d="m4.4 7.2 1.9 1.9 3.3-3.8" stroke="var(--g0)"></path>',
    "Connected",
  ],
  connecting: [
    '<circle cx="7" cy="7" r="5.2"></circle><path d="M7 3.6a3.4 3.4 0 010 6.8z" fill="currentColor" stroke="none"></path>',
    "Connecting…",
  ],
  disconnected: [
    '<circle cx="7" cy="7" r="5.2" stroke-dasharray="2.2 2.2"></circle>',
    "Not connected",
  ],
};
const GLYPH: Record<SourceState, string> = {
  connected: "merged",
  connecting: "running",
  disconnected: "queued",
};

function status(state: SourceState): string {
  const [shape, label] = STATE[state];
  return `<span class="ds-status" data-source-state="${state}"><svg class="ds-glyph ds-glyph-${GLYPH[state]}" viewBox="0 0 14 14" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${shape}</svg>${label}</span>`;
}

function schemaFields(schema: IssueSource["settings"]["schema"]): Field[] {
  if (typeof schema !== "object" || schema === null) return [];
  const properties = schema.properties;
  if (typeof properties !== "object" || properties === null) return [];
  const required = Array.isArray(schema.required) ? schema.required : [];
  return Object.entries(properties as Record<string, unknown>).flatMap(([name, value]) => {
    if (typeof value !== "object" || value === null) return [];
    const property = value as Record<string, unknown>;
    const choices =
      property.type === "string" &&
      Array.isArray(property.enum) &&
      property.enum.every((choice) => typeof choice === "string")
        ? (property.enum as string[])
        : null;
    const kind: Field["kind"] | null = choices
      ? "choice"
      : property.type === "string"
        ? property.writeOnly === true
          ? "secret"
          : "text"
        : property.type === "boolean" || property.type === "number" || property.type === "integer"
          ? property.type
          : null;
    if (!kind) return [];
    return [
      {
        name,
        label: typeof property.title === "string" && property.title ? property.title : name,
        help: typeof property.description === "string" ? property.description : "",
        required: required.includes(name),
        kind,
        choices: choices ?? [],
      },
    ];
  });
}

function fieldMarkup(item: IssueSource, field: Field, disabled: string): string {
  const id = `issue-source-${esc(item.source)}-${esc(field.name)}`;
  const name = esc(field.name);
  const value = item.settings.values[field.name];
  const label = `${esc(field.label)}${field.required ? " (required)" : ""}`;
  const help = field.help ? `<p class="sub" id="${id}-help">${esc(field.help)}</p>` : "";
  const described = help ? ` aria-describedby="${id}-help"` : "";
  const required = field.required ? " required" : "";
  if (field.kind === "boolean")
    return `<div class="settings-field"><label class="settings-inherit" for="${id}"><input type="checkbox" id="${id}" name="${name}"${value === true ? " checked" : ""}${described}${disabled}><span>${label}</span></label>${help}</div>`;
  if (field.kind === "choice") {
    const choices = field.choices
      .map(
        (choice) =>
          `<option value="${esc(choice)}"${choice === value ? " selected" : ""}>${esc(choice)}</option>`,
      )
      .join("");
    return `<div class="settings-field"><label for="${id}">${label}</label><select id="${id}" name="${name}"${described}${required}${disabled}><option value="">${field.required ? "Choose an option" : "None"}</option>${choices}</select>${help}</div>`;
  }
  if (field.kind === "secret") {
    const saved = item.settings.secretsSet.includes(field.name);
    return `<div class="settings-field"><label for="${id}">${label}</label><input type="password" id="${id}" name="${name}" autocomplete="new-password" spellcheck="false"${saved ? ' placeholder="Saved"' : required}${described}${disabled}>${help}</div>`;
  }
  const number = field.kind === "number" || field.kind === "integer";
  const shown =
    number && typeof value === "number"
      ? String(value)
      : !number && typeof value === "string"
        ? value
        : "";
  return `<div class="settings-field"><label for="${id}">${label}</label><input type="${number ? "number" : "text"}" id="${id}" name="${name}" autocomplete="off"${field.kind === "integer" ? ' step="1"' : number ? ' step="any"' : ""} value="${esc(shown)}"${described}${required}${disabled}>${help}</div>`;
}

function settingsForm(item: IssueSource, error: string, disabled: string): string {
  const fields = schemaFields(item.settings.schema);
  if (!fields.length) return "";
  const source = esc(item.source);
  const hint = fields.some(({ kind }) => kind === "secret")
    ? '<p class="sub">Leave a saved password or token blank to keep it.</p>'
    : "";
  const failure = error
    ? `<p class="settings-message err text-state-failed" role="alert" data-source-settings-error>${esc(error)}</p>`
    : "";
  return `<form class="col" data-source-settings="${source}"><fieldset><legend class="sr-only">${esc(item.label)} settings</legend>${fields.map((field) => fieldMarkup(item, field, disabled)).join("")}</fieldset>${hint}${failure}<div class="row"><button class="btn" type="submit"${disabled}>Save settings</button></div></form>`;
}

function sourceRow(item: IssueSource, view: IssueSourcesView): string {
  const source = esc(item.source);
  const headingId = `issue-source-${source}-heading`;
  const problemId = `issue-source-${source}-problem`;
  const disabled = view.busy ? " disabled" : "";
  const connected = item.state === "connected";
  const account = connected && item.account ? (item.account.name ?? item.account.id) : "";
  const webhook = item.webhookUrl ?? item.webhookPath;
  const details = connected
    ? `${account ? `<p data-source-account>Connected as ${esc(account)}</p>` : ""}${webhook ? `<p data-source-webhook>Webhook URL: <code class="break-all">${esc(webhook)}</code></p>${item.webhookUrl ? "" : '<p class="sub">Add your Paws address in front of this path.</p>'}` : ""}`
    : "";
  const problem = item.settings.problem
    ? `<p class="text-sm text-state-failed" id="${problemId}" data-source-problem>Fix these settings before connecting: ${esc(item.settings.problem)}</p>`
    : "";
  const action = connected
    ? `<button class="btn self-start" type="button" data-source-disconnect="${source}"${disabled}>Disconnect</button>`
    : `<button class="btn primary self-start" type="button" data-source-connect="${source}"${item.settings.problem ? ` disabled aria-describedby="${problemId}"` : disabled}>Connect</button>`;
  return `<article class="grid min-w-0 grid-cols-1 items-start gap-4 border-t border-border py-4 first:border-t-0 first:pt-0 last:pb-0 md:grid-cols-[11rem_minmax(0,1fr)]" data-issue-source="${source}" aria-labelledby="${headingId}"><div class="col"><h3 class="min-w-0" id="${headingId}">${esc(item.label)}</h3>${status(item.state)}</div><div class="col min-w-0">${details}${problem}${action}${settingsForm(item, view.formErrors?.[item.source] ?? "", disabled)}</div></article>`;
}

export function renderIssueSources(
  sources: readonly IssueSource[] | null,
  view: IssueSourcesView = {},
): string {
  const error = view.error ?? "";
  if (error === "" && !sources?.length) return "";
  const heading =
    '<div class="col items-start gap-3"><h2>Sources</h2><p class="sub">Connect the places Paws takes work from.</p></div>';
  const notice = view.notice
    ? `<p class="settings-message${view.notice.failed ? " err" : ""}" role="${view.notice.failed ? "alert" : "status"}" data-source-notice>${esc(view.notice.text)}</p>`
    : "";
  const body =
    error !== ""
      ? `<p class="text-state-failed" role="alert">${esc(error)}</p>`
      : `<div class="col min-w-0 gap-2" data-issue-sources>${notice}<div class="min-w-0">${sources!
          .map((item) => sourceRow(item, view))
          .join("")}</div></div>`;
  return `<section class="settings-section" data-settings-page="integrations">${heading}${body}</section>`;
}

function readIssueSourceSettings(
  form: HTMLFormElement,
  item: IssueSource,
): Record<string, unknown> {
  const fields = schemaFields(item.settings.schema);
  const config: Record<string, unknown> = { ...item.settings.values };
  for (const field of fields) {
    delete config[field.name];
    const controls = form.querySelectorAll<HTMLInputElement | HTMLSelectElement>("input, select");
    const control = Array.from(controls).find(({ name }) => name === field.name);
    if (!control) continue;
    if (field.kind === "boolean") {
      config[field.name] = (control as HTMLInputElement).checked;
      continue;
    }
    const value = control.value.trim();
    if (field.kind === "secret") control.value = "";
    if (value === "") continue;
    const number = field.kind === "number" || field.kind === "integer";
    config[field.name] = number ? Number(value) : value;
  }
  return config;
}

function connectNotice(connect: string, label: string): IssueSourcesView["notice"] {
  if (connect === "connected") return null;
  if (connect === "expired") return { text: "That sign-in expired. Connect again.", failed: true };
  return { text: `${label} could not be connected. Try again.`, failed: true };
}

export function createIssueSources() {
  let root: HTMLElement | undefined;
  let engine: string | null = null;
  let generation = 0;
  let sources: IssueSource[] | null = null;
  let error = "";
  let notice: IssueSourcesView["notice"] = null;
  let formErrors: Record<string, string> = {};
  let busy = false;
  let returned: { source: string; connect: string } | null = null;

  const paint = (preserveEdits = true) => {
    if (!root) return;
    renderMarkup(root, renderIssueSources(sources, { error, notice, formErrors, busy }), {
      preserveEdits,
    });
  };

  const call = async (path: string, method = "GET", body?: unknown) => {
    const response = await fetch(new URL(path, engine!), {
      method,
      cache: "no-store",
      headers: {
        Accept: "application/json",
        ...(method === "GET"
          ? {}
          : { "Content-Type": "application/json", "x-paws-csrf": readCsrfToken(document) }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const data = (await response.json().catch(() => ({}))) as {
      sources?: IssueSource[];
      redirect?: string;
      connected?: boolean;
      error?: string;
    };
    if (!response.ok)
      throw new Error(
        typeof data.error === "string" ? data.error : `Request failed (${response.status}).`,
        { cause: response.status },
      );
    return data;
  };

  const readReturn = () => {
    const url = new URL(location.href);
    const source = url.searchParams.get("source");
    const connect = url.searchParams.get("connect");
    if (source === null || connect === null) return;
    returned = { source, connect };
    url.searchParams.delete("source");
    url.searchParams.delete("connect");
    history.replaceState(history.state, "", url);
  };

  const load = async () => {
    const current = ++generation;
    const target = root!;
    try {
      const data = await call(PATH);
      if (current !== generation || root !== target) return;
      sources = data.sources ?? [];
      error = "";
      if (returned) {
        const { source, connect } = returned;
        returned = null;
        notice = connectNotice(
          connect,
          sources.find((item) => item.source === source)?.label ?? source,
        );
      }
    } catch (caught) {
      if (current !== generation || root !== target) return;
      sources = null;
      const missing = caught instanceof Error && caught.cause === 404;
      if (!missing) journalCaught(caught, "issue-sources.load", null);
      error = missing ? "" : caught instanceof Error ? caught.message : String(caught);
    }
    paint();
  };

  const run = async (work: () => Promise<void>, onError: (message: string) => void) => {
    busy = true;
    paint();
    let saved = false;
    try {
      await work();
      saved = true;
    } catch (caught) {
      journalCaught(caught, "issue-sources.request", null);
      onError(caught instanceof Error ? caught.message : "Try again.");
    }
    busy = false;
    paint(!saved);
  };

  const sourcePath = (source: string, action: string) =>
    `${PATH}/${encodeURIComponent(source)}/${action}`;

  const submit = (event: Event) => {
    const form = event.target as HTMLFormElement;
    const source = form.dataset.sourceSettings;
    if (source === undefined) return;
    event.preventDefault();
    const item = sources?.find((entry) => entry.source === source);
    if (!item || busy) return;
    const config = readIssueSourceSettings(form, item);
    formErrors = Object.fromEntries(Object.entries(formErrors).filter(([key]) => key !== source));
    notice = null;
    void run(
      async () => {
        const data = await call(sourcePath(source, "settings"), "PUT", { config });
        sources = data.sources ?? sources;
        notice = { text: `Saved ${item.label} settings.`, failed: false };
      },
      (message) => {
        formErrors = { ...formErrors, [source]: message };
      },
    );
  };

  const click = (event: Event) => {
    const target = (event.target as Element | null)?.closest<HTMLElement>(
      "[data-source-connect],[data-source-disconnect]",
    );
    if (!target || busy) return;
    const { sourceConnect, sourceDisconnect } = target.dataset;
    const source = sourceConnect ?? sourceDisconnect;
    const item = sources?.find((entry) => entry.source === source);
    if (!item) return;
    const failed = (message: string) => {
      notice = { text: message, failed: true };
    };
    if (sourceConnect !== undefined) {
      if (item.settings.problem) return;
      notice = null;
      void run(async () => {
        const data = await call(sourcePath(item.source, "connect"), "POST");
        if (data.redirect) {
          location.assign(data.redirect);
          return;
        }
        sources = data.sources ?? sources;
      }, failed);
      return;
    }
    if (
      !confirm(
        `Disconnect ${item.label}? Disconnecting removes what Paws stored for this source, including its position and linked people. Your settings stay.`,
      )
    )
      return;
    notice = null;
    void run(async () => {
      const data = await call(sourcePath(item.source, "disconnect"), "POST");
      sources = data.sources ?? sources;
      notice = { text: `Disconnected ${item.label}.`, failed: false };
    }, failed);
  };

  return {
    mount(next: HTMLElement, nextEngine: string | null) {
      if (root === next && engine === nextEngine) return;
      root?.removeEventListener("click", click);
      root?.removeEventListener("submit", submit);
      root = next;
      engine = nextEngine;
      sources = null;
      error = "";
      notice = null;
      formErrors = {};
      busy = false;
      root.addEventListener("click", click);
      root.addEventListener("submit", submit);
      readReturn();
      if (engine) void load();
    },
  };
}
