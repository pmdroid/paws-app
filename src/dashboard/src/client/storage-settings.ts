import { readCsrfToken } from "./csrf";
import { envNote, envVariable, type FieldSources } from "./env-source";
import { esc } from "./format";
import { settingsNumber, settingsStatus } from "./settings-markup";
import { paintSaveBar } from "./settings-save-bar";
import { renderMarkup } from "./theme";
import { settingsChoice, settingsRow, settingsSection } from "./ui/design-markup";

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
  deleteUploadedEvidence?: boolean;
  restartRequired?: boolean;
};

const PLAIN = ["bucket", "endpoint", "region", "accessKeyId"] as const;
const SECRET = ["secretAccessKey", "sessionToken"] as const;
const FIELDS = [...PLAIN, ...SECRET];
const CREDENTIALS = ["accessKeyId", ...SECRET] as const;
type Field = (typeof FIELDS)[number];

const LABELS: Record<Field, string> = {
  bucket: "Bucket",
  endpoint: "Endpoint",
  region: "Region",
  accessKeyId: "Access key ID",
  secretAccessKey: "Secret access key",
  sessionToken: "Session token (optional)",
};
const SECRET_NEEDED = "Enter the secret access key again to use a new endpoint or bucket.";

const isSecret = (key: Field) => (SECRET as readonly string[]).includes(key);

function shortKey(id: string): string {
  return id.length > 8 ? `${id.slice(0, 4)}…${id.slice(-2)}` : id;
}

export function createStorageSettings() {
  let root: HTMLElement;
  let engine: string | null;
  let data: Storage | null = null;
  let draft: Record<string, string> = {};
  let busy: string | null = null;
  let replacing = false;
  let loadError: string | null = null;
  let saveError: string | null = null;
  let saved: string | null = null;
  let check: { ok: boolean; text: string } | null = null;
  let generation = 0;
  let restart = false;

  const variable = (key: Field) => envVariable(data?.sources, key);
  const input = (key: Field, attributes = "") => {
    const held = variable(key);
    const stored = key === "secretAccessKey" ? data?.hasSecretAccessKey : data?.hasSessionToken;
    const state = held
      ? " readonly"
      : isSecret(key)
        ? stored
          ? ' placeholder="Saved, enter a new one to replace it"'
          : ""
        : " required";
    return `<input id="storage-${key}" name="${key}" type="${isSecret(key) ? "password" : "text"}" value="${esc(draft[key] ?? "")}" autocomplete="${isSecret(key) ? "new-password" : "off"}"${state}${attributes}>${held ? envNote(held) : ""}`;
  };

  const credentials = () => {
    const complete = Boolean(data?.accessKeyId && data.hasSecretAccessKey);
    const open = replacing || !complete;
    const held = new Set(CREDENTIALS.map(variable).filter((name) => name !== null));
    const summary = complete
      ? `${settingsStatus("ok", `Access key ${shortKey(data!.accessKeyId!)} · secret set${data!.hasSessionToken ? " · session token set" : ""}`)}${open ? "" : [...held].map(envNote).join("")}`
      : "";
    const fields = open
      ? CREDENTIALS.map(
          (key) =>
            `<div class="settings-stacked"><label for="storage-${key}">${LABELS[key]}</label>${input(key)}</div>`,
        ).join("")
      : "";
    const toggle =
      !complete || CREDENTIALS.every(variable)
        ? ""
        : replacing
          ? '<button class="btn compact" type="button" data-storage="keep">Keep the saved credentials</button>'
          : '<button class="btn compact" type="button" id="storage-replace" data-storage="replace">Replace credentials</button>';
    const result = check
      ? `<div role="${check.ok ? "status" : "alert"}">${settingsStatus(check.ok ? "ok" : "bad", check.text)}</div>`
      : "";
    return settingsRow(
      {
        label: "Credentials",
        help: "Stored encrypted. The secret is never shown again.",
      },
      `${summary}${fields}<div class="row">${toggle}<button class="btn compact" type="button" id="storage-check" data-storage="check">Check connection</button></div>${result}`,
    );
  };

  const bucketRows = () =>
    settingsRow({ label: "Bucket", controlId: "storage-bucket" }, input("bucket")) +
    settingsRow(
      {
        label: "Endpoint",
        controlId: "storage-endpoint",
        help: "Paws addresses objects as endpoint/bucket/object. Use https, or http on localhost or a private network you listed.",
      },
      input(
        "endpoint",
        ' aria-describedby="storage-endpoint-hint" placeholder="https://s3.example.com"',
      ),
    ) +
    settingsRow(
      { label: "Region", controlId: "storage-region" },
      input("region", ' placeholder="us-east-1"'),
    ) +
    credentials();

  const form = () => {
    const local = draft.kind !== "s3";
    const locked = FIELDS.some(variable);
    const kinds = [
      ["local", "Local disk"],
      ["s3", "S3-compatible bucket"],
    ] as const;
    const days = data?.closeoutLogRetentionDays;
    const storage = data?.kind === "s3" ? "S3 storage" : "Local disk";
    return `<form id="storage-settings-form" data-workspace-status="${storage}" data-workspace-detail="${restart ? "Restart required" : data?.kind === "s3" ? esc(data.bucket ?? "") : ""}" data-workspace-tone="${restart ? "warn" : "mute"}"><fieldset${busy ? " disabled" : ""}><div>
      ${settingsSection("Destination")}
      ${settingsRow(
        {
          label: "Storage",
          controlId: "storage-kind",
          help: "Local disk or an S3-compatible bucket.",
        },
        `<select id="storage-kind" name="kind" aria-describedby="storage-kind-hint"${locked ? " disabled" : ""}>${kinds.map(([value, label]) => `<option value="${value}"${draft.kind === value ? " selected" : ""}>${label}</option>`).join("")}</select>${restart ? `<div role="status">${settingsStatus("attention", "Restart Paws to apply the storage settings.")}</div>` : ""}`,
      )}
      ${local ? "" : bucketRows()}
      ${
        days === undefined
          ? ""
          : `${settingsSection("Retention")}${settingsRow(
              {
                label: "Closeout logs",
                controlId: "storage-days",
                hint: "Delete the Closeout logs of finished issues after this many days. 0 keeps them forever.",
              },
              settingsNumber({
                id: "storage-days",
                name: "days",
                value: draft.days ?? "",
                unit: "days",
                min: 0,
                max: 3650,
                step: 1,
                hint: "Default 14",
                required: true,
              }),
            )}${settingsChoice({
              kind: "toggle",
              name: "deleteUploadedEvidence",
              label: "Delete copies that are on the pull request",
              hint: "Once a day, for finished issues whose pull request is merged or closed. Drawings stay in Paws.",
              defaultChecked: draft.deleteUploadedEvidence === "true",
            })}`
      }
    </div></fieldset></form>`;
  };

  const paintBar = () =>
    paintSaveBar("storage", data && root.isConnected ? { busy, error: saveError, saved } : null);
  const paint = () => {
    const retry = engine
      ? '<button class="btn compact" type="button" data-storage="reload">Try again</button>'
      : "";
    renderMarkup(
      root,
      data
        ? form()
        : loadError
          ? `<div class="col items-start"><div role="alert">${settingsStatus("bad", loadError)}</div>${retry}</div>`
          : '<p class="settings-empty" role="status">Loading storage…</p>',
      { preserveEdits: false },
    );
    paintBar();
  };
  const read = () => {
    for (const field of root.querySelectorAll<HTMLInputElement | HTMLSelectElement>(
      "input, select",
    ))
      draft[field.name] =
        field instanceof HTMLInputElement && field.type === "checkbox"
          ? String(field.checked)
          : field.value;
  };
  const body = (retention: boolean) => ({
    kind: draft.kind,
    ...(draft.kind === "s3"
      ? Object.fromEntries(
          FIELDS.flatMap((key) =>
            variable(key) || (isSecret(key) && !draft[key]) ? [] : [[key, draft[key] ?? ""]],
          ),
        )
      : {}),
    ...(retention && data?.closeoutLogRetentionDays !== undefined
      ? {
          closeoutLogRetentionDays: Number(draft.days),
          deleteUploadedEvidence: draft.deleteUploadedEvidence === "true",
        }
      : {}),
  });
  const clear = () => {
    saveError = null;
    saved = null;
    check = null;
  };
  const reset = () => {
    if (!data) return;
    replacing = false;
    draft = {
      kind: data.kind,
      days: String(data.closeoutLogRetentionDays ?? 0),
      deleteUploadedEvidence: String(data.deleteUploadedEvidence ?? false),
    };
    for (const key of PLAIN) draft[key] = data[key] ?? "";
    for (const key of SECRET) draft[key] = "";
  };
  /* Security: Paws never sends a saved secret to another bucket or endpoint, so a move needs it again. */
  const secretMissing = () =>
    draft.kind === "s3" &&
    data?.kind === "s3" &&
    data.hasSecretAccessKey &&
    !variable("secretAccessKey") &&
    !draft.secretAccessKey &&
    (draft.bucket !== data.bucket || draft.endpoint !== data.endpoint);
  const run = async (action: "reload" | "save" | "check") => {
    if (!engine || busy) return;
    clear();
    if (action !== "reload" && secretMissing()) {
      replacing = true;
      if (action === "check") check = { ok: false, text: SECRET_NEEDED };
      else saveError = SECRET_NEEDED;
      paint();
      root.querySelector<HTMLElement>("#storage-secretAccessKey")?.focus();
      return;
    }
    const started = generation;
    const payload = action === "reload" ? undefined : body(action === "save");
    loadError = null;
    busy = action === "check" ? "Checking connection…" : action === "save" ? "Saving…" : "Loading…";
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
      if (action === "check") {
        if (result.ok !== true) throw new Error(result.error ?? "Connection check failed.");
        check = { ok: true, text: "Connection OK." };
      } else {
        data = result as Storage;
        restart ||= !!data.restartRequired;
        reset();
        if (action === "save") saved = "Storage settings saved.";
      }
    } catch (cause) {
      if (started !== generation) return;
      const text = cause instanceof Error ? cause.message : "Could not load storage settings.";
      if (action === "check") check = { ok: false, text };
      else if (action === "save") saveError = text;
      else loadError = text;
    }
    busy = null;
    paint();
  };
  const typed = () => {
    if (busy || (saveError === null && saved === null)) return;
    saveError = null;
    saved = null;
    paintBar();
  };
  const change = (event: Event) => {
    read();
    if ((event.target as HTMLElement).tagName === "SELECT") paint();
  };
  const click = (event: Event) => {
    const action = (event.target as Element).closest<HTMLElement>("[data-storage]")?.dataset
      .storage;
    if (!action || busy) return;
    if (action === "reload") return void run("reload");
    read();
    if (action === "replace") {
      replacing = true;
      paint();
      root.querySelector<HTMLElement>("#storage-accessKeyId")?.focus();
    }
    if (action === "keep") {
      replacing = false;
      draft.accessKeyId = data?.accessKeyId ?? "";
      for (const key of SECRET) draft[key] = "";
      paint();
      root.querySelector<HTMLElement>("#storage-replace")?.focus();
    }
    if (action === "check" && root.querySelector<HTMLFormElement>("form")?.reportValidity())
      void run("check");
  };
  const submit = (event: Event) => {
    event.preventDefault();
    read();
    void run("save");
  };
  const discard = (event: Event) => {
    event.preventDefault();
    if (busy) return;
    clear();
    reset();
    paint();
  };
  const listeners = [
    ["input", typed],
    ["change", change],
    ["click", click],
    ["submit", submit],
    ["reset", discard],
  ] as const;
  return {
    mount(next: HTMLElement, nextEngine: string | null) {
      if (root === next && engine === nextEngine) return;
      for (const [type, listener] of listeners) root?.removeEventListener(type, listener);
      generation++;
      busy = null;
      data = null;
      draft = {};
      clear();
      root = next;
      engine = nextEngine;
      for (const [type, listener] of listeners) root.addEventListener(type, listener);
      if (engine) void run("reload");
      else {
        loadError = "Connect to your Paws dashboard to manage storage.";
        paint();
      }
    },
  };
}
