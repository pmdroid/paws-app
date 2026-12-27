import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { journalCaught } from "../journal";
import { readCsrfToken } from "./csrf";
import { RestartPaws } from "./restart-paws";
import { routeHref } from "./route";
import type { createRunnerVmKeys } from "./runner-vm-keys";
import { settingsAreEditable } from "./settings-pages";
import { renderMarkup } from "./theme";
import { SettingsChoice, SettingsRow, SettingsSection } from "./ui/design";
import { workspaceReader } from "./workspace-identity";

type Values = Record<string, unknown>;
type Schema = {
  type?: string;
  title?: string;
  description?: string;
  enum?: unknown[];
  oneOf?: { const?: unknown; title?: string }[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  properties?: Record<string, Schema>;
  items?: Schema;
  maxItems?: number;
  minItems?: number;
};
type Entry = {
  id: string;
  version: string;
  label: string;
  schemaVersion?: number;
  schema: Schema | false;
  scope?: "installation" | "workspace";
  fields?: { id: string; label?: string; help?: string; scope?: "installation" | "workspace" }[];
  restartRequired: boolean;
  repositoryKeys: string[];
  canEdit: boolean;
  problem?: string;
  secrets?: { id: string; label: string; help?: string }[];
  revision: number;
  workspace: Values;
  defaults: Values;
  bindings: { id: string; label: string; help?: string; version: number }[];
  canCheck: boolean;
};
type Listing = { admin: boolean; entries: Entry[]; repositories?: string[] };
type Access = {
  commit: string;
  agent: string[];
  checks: string[];
  preview: string[];
  implementer: { tools: string[]; notes: string[] };
  reviewer: { tools: string[]; notes: string[] };
};
function RepositoryAccess({ repositories, engine }: { repositories: string[]; engine: string }) {
  const [repository, setRepository] = useState("");
  const [view, setView] = useState<Access | null>();
  useEffect(() => {
    setView(undefined);
    if (!repository) return;
    let active = true;
    const url = new URL("/api/settings/plugins", engine);
    url.searchParams.set("repository", repository);
    void fetch(url, { cache: "no-store" })
      .then(async (r) => (r.ok ? (await r.json()).access : null))
      .then((value) => {
        if (active) setView(value ?? null);
      })
      .catch((error) => {
        journalCaught(error, "plugin-settings.repository", null);
        if (active) setView(null);
      });
    return () => {
      active = false;
    };
  }, [engine, repository]);
  if (!repositories.length) return null;
  return (
    <>
      <SettingsSection>Repository access</SettingsSection>
      <SettingsRow label="Repository" hint="From .agents/paws.yaml on the default branch.">
        <select
          aria-label="Repository"
          value={repository}
          onChange={(e) => setRepository(e.target.value)}
        >
          <option value="">Choose a repository</option>
          {repositories.map((r) => (
            <option key={r}>{r}</option>
          ))}
        </select>
      </SettingsRow>
      {repository && view === null && (
        <p role="status">Could not read the default branch settings.</p>
      )}
      {view && (
        <>
          <SettingsRow
            label="Secrets visible to the agent"
            hint={
              view.agent.length
                ? "These values are available to the coding agent and its commands."
                : "No agent access requested."
            }
          >
            <strong>{view.agent.join(", ") || "None"}</strong>
          </SettingsRow>
          <SettingsRow label="Check secrets">{view.checks.join(", ") || "None"}</SettingsRow>
          <SettingsRow label="Preview secrets">{view.preview.join(", ") || "None"}</SettingsRow>
          {(["implementer", "reviewer"] as const).map((role) => (
            <SettingsRow
              key={role}
              label={role === "implementer" ? "Implementer tools" : "Reviewer tools"}
              hint={view[role].notes.join(" ")}
            >
              {view[role].tools.join(", ") || "None"}
            </SettingsRow>
          ))}
          <p className="ds-hint">
            Based on {view.commit.slice(0, 8)}. Built-in tools also count toward the run limit.
          </p>
        </>
      )}
    </>
  );
}
type Health = {
  state: "working" | "limited" | "rejected" | "unreachable";
  facts: { name: string; text: string }[];
};
const labels = {
  working: "Working",
  limited: "Limited",
  rejected: "Key rejected",
  unreachable: "Can’t reach",
};
const unsupported = "This field uses a schema the form cannot edit.";
const labelFor = (key: string, schema: Schema) =>
  typeof schema?.title === "string"
    ? schema.title
    : key.replace(/[-_]/g, " ").replace(/^./, (c) => c.toUpperCase());

function Field({
  schema: s,
  value,
  set,
  label,
  level = 0,
}: {
  schema: Schema;
  value: unknown;
  set: (value: unknown) => void;
  label: string;
  level?: number;
}) {
  if (level > 5 || !s || typeof s !== "object") return <p>{unsupported}</p>;
  const choices = s.oneOf ?? s.enum?.map((choice) => ({ const: choice, title: undefined }));
  if (
    choices?.length &&
    choices.every((v) => ["number", "string", "boolean"].includes(typeof v.const))
  )
    return (
      <select
        aria-label={label}
        value={choices.findIndex((choice) => choice.const === value)}
        onChange={(e) => set(choices[Number(e.target.value)]!.const)}
      >
        <option disabled value="-1">
          Choose a value
        </option>
        {choices.map((v, i) => (
          <option key={i} value={i}>
            {v.title ?? String(v.const)}
          </option>
        ))}
      </select>
    );
  if (s.type === "boolean")
    return (
      <SettingsChoice
        kind="toggle"
        aria-label={label}
        label={value === true ? "On" : "Off"}
        checked={value === true}
        onChange={(e) => set(e.target.checked)}
      />
    );
  if (s.type === "string")
    return (
      <input
        aria-label={label}
        type="text"
        minLength={s.minLength}
        maxLength={s.maxLength}
        value={String(value ?? "")}
        onChange={(e) => set(e.target.value)}
      />
    );
  if (s.type === "integer" || s.type === "number")
    return (
      <input
        aria-label={label}
        type="number"
        min={s.minimum}
        max={s.maximum}
        step={s.type === "integer" ? 1 : "any"}
        value={String(value ?? "")}
        onChange={(e) => set(e.target.value === "" ? undefined : e.target.valueAsNumber)}
      />
    );
  if (s.type === "object" && s.properties && Object.keys(s.properties).length <= 24) {
    const obj = (value ?? {}) as Values;
    return (
      <div className="settings-panel">
        {Object.entries(s.properties).map(([k, child]) => (
          <div key={k} className="settings-panel-field">
            <span>{labelFor(k, child)}</span>
            <Field
              schema={child}
              level={level + 1}
              label={label + " " + k}
              value={obj[k]}
              set={(next) => set({ ...obj, [k]: next })}
            />
          </div>
        ))}
      </div>
    );
  }
  if (s.type === "array" && s.items && s.maxItems !== undefined && s.maxItems <= 50) {
    const list = Array.isArray(value) ? value : [];
    return (
      <div className="settings-panel">
        {list.map((item, i) => (
          <div key={i} className="settings-panel-actions">
            <Field
              schema={s.items!}
              value={item}
              label={label + " " + (i + 1)}
              level={level + 1}
              set={(next) => set(list.map((v, j) => (i === j ? next : v)))}
            />
            <button
              className="btn compact"
              type="button"
              disabled={list.length <= (s.minItems ?? 0)}
              onClick={() => set(list.filter((_, j) => j !== i))}
            >
              Remove item
            </button>
          </div>
        ))}
        <button
          className="btn compact"
          type="button"
          disabled={list.length >= s.maxItems}
          onClick={() =>
            set([
              ...list,
              s.items?.enum?.[0] ??
                (s.items?.type === "boolean" ? false : s.items?.type === "object" ? {} : ""),
            ])
          }
        >
          Add item
        </button>
      </div>
    );
  }
  if (s.type === "object")
    return (
      <textarea
        aria-label={label}
        rows={6}
        defaultValue={JSON.stringify(value ?? {}, null, 2)}
        onChange={(e) => {
          try {
            const next = JSON.parse(e.target.value);
            e.target.setCustomValidity("");
            set(next);
          } catch {
            e.target.setCustomValidity("Enter a JSON object.");
            e.target.reportValidity();
          }
        }}
      />
    );
  return <p>{unsupported}</p>;
}

export async function pluginSettingsRequest(engine: string, method: string, body?: unknown) {
  const response = await fetch(new URL("/api/settings/plugins", engine), {
    method,
    cache: "no-store",
    headers: { "content-type": "application/json", "x-paws-csrf": readCsrfToken(document) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Cannot load plugins.");
  return result;
}

/* Why: The plugin's own order, labels and help come first. A field it doesn't describe follows with the schema's words. */
function shownFields(plugin: Entry) {
  const properties = (plugin.schema && plugin.schema.properties) || {};
  const named = (plugin.fields ?? []).filter(({ id }) => Object.hasOwn(properties, id));
  const rest = Object.keys(properties).filter((key) => !named.some(({ id }) => id === key));
  return [
    ...named,
    ...rest.map((id) => ({ id, label: undefined, help: undefined, scope: undefined })),
  ].map(({ id, label, help, scope }) => ({
    key: id,
    schema: properties[id]!,
    label: label ?? labelFor(id, properties[id]!),
    help: help ?? properties[id]?.description,
    everywhere: (scope ?? plugin.scope) === "installation",
  }));
}

type Connection = ReturnType<typeof createRunnerVmKeys>;

function PluginPage({
  engine,
  id,
  head,
  connection,
}: {
  engine: string;
  id: string;
  head: HTMLElement;
  connection: Connection;
}) {
  const [data, setData] = useState<Listing>();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [changes, setChanges] = useState<Values>();
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const [health, setHealth] = useState<Health>();
  const [kind, name = id] = id.split(":");
  const editable = settingsAreEditable();
  const plugin = data?.entries.find((entry) => entry.id === id);
  const request = (method: string, body?: unknown) => pluginSettingsRequest(engine, method, body);
  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setNote("");
    setError("");
    try {
      await action();
    } catch (e) {
      journalCaught(e, "plugin-settings.run", null);
      setError(e instanceof Error ? e.message : "Try again.");
    } finally {
      setBusy(false);
    }
  };
  const load = async () => {
    setData(await request("GET"));
    setChanges(undefined);
    setSecrets({});
  };
  useEffect(() => {
    void run(load);
  }, [engine]);
  const typed = Object.fromEntries(
    Object.entries(secrets).flatMap(([slot, value]) =>
      value.trim() ? [[slot, value.trim()]] : [],
    ),
  );
  const dirty = changes !== undefined || Object.keys(typed).length > 0;
  const save = (current: Entry) =>
    run(async () => {
      await request("PUT", {
        id,
        expectedRevision: current.revision,
        values: changes ?? current.workspace,
        ...(Object.keys(typed).length ? { secrets: typed } : {}),
      });
      setSecrets({});
      await load();
      setHealth(undefined);
      if (kind === "vm-provider") connection.reload();
      setNote(
        current.restartRequired ? "Settings saved. Restart Paws to apply them." : "Settings saved.",
      );
    });
  const bind = (slot: string, version: number, secret?: string) =>
    run(async () => {
      await request(secret ? "POST" : "DELETE", { id, slot, version, secret });
      setHealth(undefined);
      await load();
      setNote(secret ? "Credential saved." : "Credential removed.");
    });
  const admin = editable && data?.admin === true;
  const fields = plugin ? shownFields(plugin) : [];
  const values = changes ?? plugin?.workspace ?? {};
  return (
    <div data-design-primitive="">
      {createPortal(
        <header className="settings-head">
          <div>
            <a href={routeHref({ view: "workspace", page: "plugins" })}>Plugins</a>
            <h1>{plugin?.label ?? name}</h1>
            {plugin && (
              <p className="settings-lede">
                Version {plugin.version}
                {plugin.schemaVersion !== undefined &&
                  ` · Settings version ${plugin.schemaVersion}`}
              </p>
            )}
          </div>
        </header>,
        head,
      )}
      {error && (
        <p role="alert">
          {error}{" "}
          <button className="btn compact" disabled={busy} onClick={() => void run(load)}>
            Reload
          </button>
        </p>
      )}
      {note && <p role="status">{note}</p>}
      {!data && busy && <p role="status">Loading the plugin’s settings…</p>}
      {data && !plugin && (
        <p className="settings-empty">
          This plugin isn’t running, so its settings can’t be shown. Your saved settings are kept.
        </p>
      )}
      {data && plugin && (
        <div data-plugin-settings="">
          {(kind === "agent-tool" || kind === "secrets-provider") && (
            <RepositoryAccess
              key={plugin.revision}
              engine={engine}
              repositories={data.repositories ?? []}
            />
          )}
          <SettingsSection>Settings</SettingsSection>
          {plugin.problem && (
            <p role={admin ? "alert" : undefined}>
              {admin ? plugin.problem : "A workspace admin has to check these settings."}
            </p>
          )}
          {!admin && (
            <p className="ds-hint">View only. Ask a workspace admin to change these settings.</p>
          )}
          {admin && !plugin.canEdit && !plugin.problem && (
            <p className="ds-hint">The operator of this Paws manages these settings.</p>
          )}
          {admin && plugin.canEdit && plugin.restartRequired && (
            <RestartPaws
              engine={engine}
              hint={
                dirty
                  ? "Save your changes first. They apply after a restart."
                  : "Saved changes apply after a restart."
              }
              disabled={dirty}
            />
          )}
          {fields.length === 0 && !plugin.secrets?.length && (
            <p className="settings-empty">This plugin has no settings.</p>
          )}
          {fields.map(({ key, schema, label, help, everywhere }) => {
            const source = Object.hasOwn(values, key)
              ? everywhere
                ? "Applies to every workspace of this Paws."
                : "Workspace setting."
              : Object.hasOwn(plugin.defaults, key)
                ? "Plugin default."
                : "Not set.";
            const own =
              plugin.repositoryKeys.includes(key) &&
              "A repository can set its own value in .agents/paws.yaml.";
            const change = (value: unknown) => {
              const next = { ...values };
              if (value === undefined) delete next[key];
              else next[key] = value;
              setChanges(next);
            };
            return (
              <SettingsRow
                key={key}
                label={label}
                hint={[help, source, own].filter(Boolean).join(" ")}
              >
                <fieldset disabled={!admin || !plugin.canEdit || busy} className="min-w-0">
                  <Field
                    label={label}
                    schema={schema}
                    value={Object.hasOwn(values, key) ? values[key] : plugin.defaults[key]}
                    set={change}
                  />
                  {admin && plugin.canEdit && Object.hasOwn(values, key) && (
                    <button
                      type="button"
                      className="btn compact"
                      data-variant="ghost"
                      onClick={() => change(undefined)}
                    >
                      Reset
                    </button>
                  )}
                </fieldset>
              </SettingsRow>
            );
          })}
          {admin &&
            plugin.canEdit &&
            plugin.secrets?.map((slot) => (
              <SettingsRow
                key={slot.id}
                label={slot.label}
                hint={[slot.help, "Leave blank to keep the current one."].filter(Boolean).join(" ")}
              >
                <input
                  type="password"
                  aria-label={slot.label}
                  autoComplete="new-password"
                  spellCheck={false}
                  maxLength={8192}
                  disabled={busy}
                  value={secrets[slot.id] ?? ""}
                  onChange={(e) => setSecrets({ ...secrets, [slot.id]: e.target.value })}
                />
              </SettingsRow>
            ))}
          {plugin.bindings.map((slot) => (
            <SettingsRow
              key={slot.id}
              label={slot.label}
              hint={[
                slot.help,
                slot.version
                  ? "Connected. Paws never displays a saved credential."
                  : "Not connected.",
              ]
                .filter(Boolean)
                .join(" ")}
            >
              {admin && (
                <form
                  className="settings-panel-actions"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const input = event.currentTarget.querySelector("input")!;
                    const secret = input.value.trim();
                    input.value = "";
                    if (secret) void bind(slot.id, slot.version, secret);
                  }}
                >
                  <input
                    type="password"
                    aria-label={slot.label}
                    required
                    maxLength={8192}
                    autoComplete="new-password"
                    disabled={busy || dirty}
                  />
                  <button className="btn compact" disabled={busy || dirty}>
                    {slot.version ? "Replace" : "Connect"}
                  </button>
                  {slot.version > 0 && (
                    <button
                      className="btn compact"
                      disabled={busy || dirty}
                      type="button"
                      onClick={() => void bind(slot.id, slot.version)}
                    >
                      {kind === "agent-tool" ? "Remove key" : "Remove"}
                    </button>
                  )}
                </form>
              )}
            </SettingsRow>
          ))}
          {plugin.canCheck && (
            <SettingsRow label="Health" hint={health ? labels[health.state] : "Not checked yet"}>
              {health?.facts.map((fact, i) => (
                <p key={i}>
                  {fact.name} · {fact.text}
                </p>
              ))}
              {admin && (
                <button
                  className="btn compact"
                  disabled={busy || dirty}
                  onClick={() => void run(async () => setHealth(await request("POST", { id })))}
                >
                  {id === "agent-tool:mcp" ? "Test and refresh tools" : "Check now"}
                </button>
              )}
            </SettingsRow>
          )}
          {admin && plugin.canEdit && (dirty || plugin.problem) && (
            <div className="settings-panel-actions">
              <button className="btn primary" disabled={busy} onClick={() => void save(plugin)}>
                Save settings
              </button>
              <button
                className="btn"
                disabled={busy || !dirty}
                onClick={() => {
                  setChanges(undefined);
                  setSecrets({});
                }}
              >
                Discard
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/* Why: The header and the VM provider's connection come before the settings, and the connection paints its own markup, so each has its own place on the page. */
export function mountPluginPage(root: HTMLElement, engine: string, connection: Connection) {
  const id = root.dataset.plugin!;
  const [kind, name] = id.split(":");
  const head = document.querySelector<HTMLElement>("#plugin-head");
  if (!head) return;
  const provider = document.querySelector<HTMLElement>("#plugin-connection");
  if (provider && kind === "vm-provider") connection.mount(provider, engine, name);
  renderMarkup(
    root,
    <PluginPage
      engine={engine}
      id={id}
      head={head}
      connection={connection}
      key={`${workspaceReader()} ${id}`}
    />,
    { preserveEdits: false },
  );
}
