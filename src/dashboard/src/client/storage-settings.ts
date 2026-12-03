import { readCsrfToken } from "./csrf";
import { envNote, envVariable, type FieldSources } from "./env-source";
import { esc } from "./format";
import { renderMarkup } from "./theme";

type Storage = {
  kind: "local" | "s3";
  source: string;
  bucket: string | null;
  endpoint: string | null;
  region: string | null;
  accessKeyId: string | null;
  hasSecretAccessKey: boolean;
  hasSessionToken: boolean;
  sources?: FieldSources;
  closeoutLogRetentionDays?: number;
  restartRequired?: boolean;
};

const fields = [
  ["bucket", "Bucket"],
  ["endpoint", "Endpoint"],
  ["region", "Region"],
  ["accessKeyId", "Access key ID"],
  ["secretAccessKey", "Secret access key"],
  ["sessionToken", "Session token (optional)"],
] as const;

export function createStorageSettings() {
  let root: HTMLElement;
  let engine: string | null;
  let data: Storage | null = null;
  let draft: Record<string, string> = {};
  let busy = false;
  let message = "";
  let error = false;
  let generation = 0;
  let restart = false;
  const paint = () => {
    const locked = fields.some(([key]) => envVariable(data?.sources, key));
    const field = (key: string, label: string, secret = false) => {
      const saved = key === "secretAccessKey" ? data?.hasSecretAccessKey : data?.hasSessionToken;
      const variable = envVariable(data?.sources, key);
      return `<div class="settings-field"><label for="storage-${key}">${label}</label><input id="storage-${key}" name="${key}" type="${secret ? "password" : "text"}" value="${esc(draft[key] ?? "")}" autocomplete="${secret ? "new-password" : "off"}"${variable ? " readonly" : `${secret && saved ? ' placeholder="Saved, enter a new one to replace it"' : ""}${!secret && key !== "sessionToken" ? " required" : ""}`}>${variable ? envNote(variable) : ""}${key === "endpoint" ? `<p class="ds-hint">Paws uses path-style addressing: endpoint/bucket/object. Use https, or http on localhost or your tailnet.</p>` : ""}</div>`;
    };
    const days = data?.closeoutLogRetentionDays;
    const summary = data
      ? [
          data.kind === "s3" ? "S3" : "Local",
          ...(data.kind === "s3" && data.bucket ? [data.bucket] : []),
          ...(days === undefined
            ? []
            : [days === 0 ? "Keep forever" : `${days} ${days === 1 ? "day" : "days"}`]),
        ].join(" · ")
      : "";
    renderMarkup(
      root,
      `<section class="settings-section"><div class="settings-label"><h2>Destination and log retention</h2></div><div class="col">
      ${
        data
          ? `<p id="storage-summary"><b>${esc(summary)}</b></p><details id="storage-edit"><summary class="btn">Edit</summary><form id="storage-form" class="col"><fieldset class="col" ${busy ? "disabled" : ""}>
        <div class="settings-field"><label for="storage-kind">Storage kind</label><select id="storage-kind" name="kind"${locked ? " disabled" : ""}><option value="local"${draft.kind === "local" ? " selected" : ""}>Local</option><option value="s3"${draft.kind === "s3" ? " selected" : ""}>S3</option></select></div>
        ${draft.kind === "s3" ? fields.map(([key, label]) => field(key, label, key === "secretAccessKey" || key === "sessionToken")).join("") : ""}
        ${days !== undefined ? `<div class="settings-field"><label for="storage-days">Delete Closeout logs of finished issues after N days</label><input id="storage-days" name="days" type="number" min="0" max="3650" step="1" required value="${esc(draft.days ?? "0")}"><small class="sub">0 = keep forever</small></div>` : ""}
        <div class="row"><button class="btn primary" type="submit">Save storage settings</button><button class="btn" type="button" data-storage="check">Check connection</button><button class="btn" type="button" data-storage="cancel">Cancel</button></div>
      </fieldset></form></details>`
          : ""
      }
      ${message ? `<p class="settings-message${error ? " err" : ""}" role="${error ? "alert" : "status"}">${esc(message)}</p>` : ""}
      ${restart ? '<p role="status">Restart Paws to apply the storage settings.</p>' : ""}
      ${data || !engine ? "" : `<div class="row"><button class="btn" type="button" data-storage="reload" ${busy ? "disabled" : ""}>Reload</button></div>`}
    </div></section>`,
    );
  };
  const read = () => {
    for (const input of root.querySelectorAll<HTMLInputElement | HTMLSelectElement>(
      "input, select",
    ))
      draft[input.name] = input.value;
  };
  const body = (retention: boolean) => ({
    kind: draft.kind,
    ...(draft.kind === "s3"
      ? Object.fromEntries(
          fields.flatMap(([key]) =>
            envVariable(data?.sources, key) ||
            ((key === "secretAccessKey" || key === "sessionToken") && !draft[key])
              ? []
              : [[key, draft[key] ?? ""]],
          ),
        )
      : {}),
    ...(retention && data?.closeoutLogRetentionDays !== undefined
      ? { closeoutLogRetentionDays: Number(draft.days) }
      : {}),
  });
  const reset = () => {
    if (!data) return;
    draft = { kind: data.kind, days: String(data.closeoutLogRetentionDays ?? 0) };
    for (const [key] of fields)
      draft[key] = key === "secretAccessKey" || key === "sessionToken" ? "" : (data[key] ?? "");
  };
  const run = async (action: "reload" | "save" | "check") => {
    if (!engine || busy) return;
    const started = generation;
    const payload = action === "reload" ? undefined : body(action === "save");
    busy = true;
    error = false;
    message =
      action === "check"
        ? "Checking connection…"
        : action === "save"
          ? "Saving…"
          : "Loading storage…";
    paint();
    try {
      const response = await fetch(
        new URL(`/api/settings/storage${action === "check" ? "/check" : ""}`, engine),
        {
          method: action === "reload" ? "GET" : action === "save" ? "PUT" : "POST",
          cache: "no-store",
          headers: {
            Accept: "application/json",
            ...(payload
              ? { "Content-Type": "application/json", "x-paws-csrf": readCsrfToken(document) }
              : {}),
          },
          ...(payload ? { body: JSON.stringify(payload) } : {}),
        },
      );
      const result = await response.json();
      if (started !== generation) return;
      if (!response.ok) throw new Error(result.error ?? `Request failed (${response.status}).`);
      if (action === "check" && result.ok !== true)
        throw new Error(result.error ?? "Connection check failed.");
      if (action !== "check") {
        if (action === "save") root.querySelector("#storage-edit")?.removeAttribute("open");
        data = result as Storage;
        restart ||= !!data.restartRequired;
        reset();
      }
      message =
        action === "check" ? "Connection OK." : action === "save" ? "Storage settings saved." : "";
    } catch (cause) {
      if (started !== generation) return;
      error = true;
      message = cause instanceof Error ? cause.message : "Could not load storage settings.";
    }
    busy = false;
    paint();
  };
  const change = (event: Event) => {
    read();
    if ((event.target as HTMLElement).tagName === "SELECT") paint();
  };
  const click = (event: Event) => {
    const action = (event.target as Element).closest<HTMLElement>("[data-storage]")?.dataset
      .storage;
    if (action === "reload") void run("reload");
    if (action === "cancel" && !busy) {
      root.querySelector("#storage-edit")?.removeAttribute("open");
      reset();
      message = "";
      paint();
      root.querySelector<HTMLElement>("#storage-edit > summary")?.focus();
    }
    if (action === "check") {
      read();
      if (root.querySelector<HTMLFormElement>("form")?.reportValidity()) void run("check");
    }
  };
  const submit = (event: Event) => {
    event.preventDefault();
    read();
    void run("save");
  };
  return {
    mount(next: HTMLElement, nextEngine: string | null) {
      if (root === next && engine === nextEngine) return;
      root?.removeEventListener("change", change);
      root?.removeEventListener("click", click);
      root?.removeEventListener("submit", submit);
      generation++;
      busy = false;
      data = null;
      draft = {};
      root = next;
      engine = nextEngine;
      root.addEventListener("change", change);
      root.addEventListener("click", click);
      root.addEventListener("submit", submit);
      if (engine) void run("reload");
      else {
        message = "Connect to your Paws dashboard to manage storage.";
        paint();
      }
    },
  };
}
