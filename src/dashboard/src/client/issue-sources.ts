import { journalCaught } from "../journal";
import { readCsrfToken } from "./csrf";
import { esc } from "./format";
import {
  plainMarkup,
  settingsButtons,
  settingsCheckbox,
  settingsInput,
  settingsSubmitRow,
} from "./settings-forms";
import { settingsStatus } from "./settings-markup";
import { renderMarkup } from "./theme";
import { settingsRow, settingsSection } from "./ui/design-markup";

type SourceState = "disconnected" | "connecting" | "connected";

export type IssueSource = {
  source: string;
  label: string;
  state: SourceState;
  account: { id: string; name: string | null } | null;
  connectedAt: number | null;
  /** Why a connected source takes no work now. */
  problem: string | null;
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
  notice?: { source: string; text: string; failed: boolean } | null;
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

const STATE: Record<SourceState, readonly [Parameters<typeof settingsStatus>[0], string]> = {
  connected: ["ok", "Connected"],
  connecting: ["attention", "Connecting…"],
  disconnected: ["off", "Not connected"],
};

const BROKEN = ["bad", "Not taking new work"] as const;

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
  const id = `issue-source-${item.source}-${field.name}`;
  const name = esc(field.name);
  const value = item.settings.values[field.name];
  const label = `${field.label}${field.required ? " (required)" : ""}`;
  const hint = field.help ? { hint: field.help } : {};
  const described = field.help ? ` aria-describedby="${esc(id)}-hint"` : "";
  const required = field.required ? " required" : "";
  if (field.kind === "boolean")
    return settingsRow(
      { label, controlId: id, ...hint },
      settingsCheckbox(
        `id="${esc(id)}" name="${name}"${described}${disabled}`,
        "On",
        value === true,
      ),
    );
  if (field.kind === "choice") {
    const choices = field.choices
      .map(
        (choice) =>
          `<option value="${esc(choice)}"${choice === value ? " selected" : ""}>${esc(choice)}</option>`,
      )
      .join("");
    return settingsRow(
      { label, controlId: id, ...hint },
      `<select id="${esc(id)}" name="${name}"${described}${required}${disabled}><option value="">${field.required ? "Choose an option" : "None"}</option>${choices}</select>`,
    );
  }
  if (field.kind === "secret") {
    const saved = item.settings.secretsSet.includes(field.name);
    return settingsInput({
      id,
      label,
      ...hint,
      attributes: `type="password" name="${name}" autocomplete="new-password" spellcheck="false"${saved ? ' placeholder="Saved"' : required}${disabled}`,
      note: saved ? '<p class="ds-hint">Leave it blank to keep the saved one.</p>' : "",
    });
  }
  const number = field.kind === "number" || field.kind === "integer";
  const shown =
    number && typeof value === "number"
      ? String(value)
      : !number && typeof value === "string"
        ? value
        : "";
  return settingsInput({
    id,
    label,
    ...hint,
    attributes: `type="${number ? "number" : "text"}" name="${name}" autocomplete="off"${field.kind === "integer" ? ' step="1"' : number ? ' step="any"' : ""} value="${esc(shown)}"${required}${disabled}`,
  });
}

function settingsForm(item: IssueSource, error: string, disabled: string): string {
  const fields = schemaFields(item.settings.schema);
  if (!fields.length) return "";
  const failure = error
    ? `<div role="alert" data-source-settings-error>${settingsStatus("bad", error)}</div>`
    : "";
  return plainMarkup(
    `<form data-source-settings="${esc(item.source)}" aria-label="${esc(item.label)} settings">${fields.map((field) => fieldMarkup(item, field, disabled)).join("")}${settingsSubmitRow(`${failure}${settingsButtons(`<button class="btn" type="submit"${disabled}>Save settings</button>`)}`)}</form>`,
  );
}

function noticeMarkup(notice: IssueSourcesView["notice"]): string {
  return notice
    ? `<div role="${notice.failed ? "alert" : "status"}" data-source-notice>${settingsStatus(notice.failed ? "bad" : "ok", notice.text)}</div>`
    : "";
}

function sourceSection(item: IssueSource, view: IssueSourcesView): string {
  const source = esc(item.source);
  const problemId = `issue-source-${source}-problem`;
  const disabled = view.busy ? " disabled" : "";
  const connected = item.state === "connected";
  const account = connected && item.account ? (item.account.name ?? item.account.id) : "";
  const webhook = connected ? (item.webhookUrl ?? item.webhookPath) : null;
  const [state, word] = connected && item.problem ? BROKEN : STATE[item.state];
  const status = `<div data-source-state="${item.state}">${settingsStatus(state, account ? `${word} · ${account}` : word)}</div>`;
  const problem = item.settings.problem
    ? `<p class="ds-hint" id="${problemId}" data-source-problem>Fix these settings before connecting: ${esc(item.settings.problem)}</p>`
    : "";
  const broken =
    connected && item.problem
      ? `<p class="ds-hint" role="alert" data-source-connection-problem>${esc(item.problem)}</p>`
      : "";
  const action = connected
    ? `<button class="btn" type="button" data-source-disconnect="${source}"${disabled}>Disconnect</button>`
    : `<button class="btn primary" type="button" data-source-connect="${source}"${item.settings.problem ? ` disabled aria-describedby="${problemId}"` : disabled}>Connect</button>`;
  const notice = view.notice?.source === item.source ? noticeMarkup(view.notice) : "";
  return `<section data-issue-source="${source}" aria-label="${esc(item.label)}">${settingsSection(item.label)}${settingsRow(
    { label: "Connection", hint: `Paws takes work from ${item.label}.` },
    `${status}${broken}${problem}${settingsButtons(action)}${notice}`,
  )}${
    webhook
      ? settingsRow(
          {
            label: "Webhook URL",
            ...(item.webhookUrl ? {} : { hint: "Add your Paws address in front of this path." }),
          },
          `<code class="break-all" data-source-webhook>${esc(webhook)}</code>`,
        )
      : ""
  }${settingsForm(item, view.formErrors?.[item.source] ?? "", disabled)}</section>`;
}

export function renderIssueSources(
  sources: readonly IssueSource[] | null,
  view: IssueSourcesView = {},
): string {
  const error = view.error ?? "";
  if (error === "" && !sources?.length) return "";
  const summary = (html: string) =>
    `${settingsSection("Sources")}${settingsRow({ label: "Connections" }, html)}`;
  // Someone can come back from signing in to a source that is no longer installed.
  const unlisted = view.notice && !sources?.some((item) => item.source === view.notice?.source);
  const body =
    error !== ""
      ? summary(`<div role="alert">${settingsStatus("bad", error)}</div>`)
      : `${unlisted ? summary(noticeMarkup(view.notice)) : ""}${sources!.map((item) => sourceSection(item, view)).join("")}`;
  return `<div data-settings-page="integrations" data-issue-sources>${body}</div>`;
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

function connectNotice(
  source: string,
  connect: string,
  label: string,
  problem: string | null,
): IssueSourcesView["notice"] {
  if (connect === "connected") return null;
  const text =
    connect === "expired"
      ? "That sign-in expired. Connect again."
      : (problem ?? `${label} could not be connected. Try again.`);
  return { source, text, failed: true };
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
        const item = sources.find((entry) => entry.source === source);
        notice = connectNotice(source, connect, item?.label ?? source, item?.problem ?? null);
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
        notice = { source, text: `Saved ${item.label} settings.`, failed: false };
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
      notice = { source: item.source, text: message, failed: true };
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
      notice = { source: item.source, text: `Disconnected ${item.label}.`, failed: false };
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
