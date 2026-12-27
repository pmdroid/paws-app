import { useEffect, useState } from "react";
import { readCsrfToken } from "./csrf";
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
  schemaVersion?: number;
  schema: Schema | false;
  revision: number;
  workspace: Values;
  defaults: Values;
  effective: Values;
  sources: Record<string, string>;
  mainCommit?: string;
  bindings: { id: string; version: number }[];
  canCheck: boolean;
};
type Listing = { admin: boolean; repositories: string[]; entries: Entry[] };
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
  if (level > 3 || !s || typeof s !== "object") return <p>{unsupported}</p>;
  if (s.enum?.length && s.enum.every((v) => ["number", "string", "boolean"].includes(typeof v)))
    return (
      <select
        aria-label={label}
        value={s.enum.indexOf(value)}
        onChange={(e) => set(s.enum![Number(e.target.value)])}
      >
        <option disabled value="-1">
          Choose a value
        </option>
        {s.enum.map((v, i) => (
          <option key={i} value={i}>
            {String(v)}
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
  return <p>{unsupported}</p>;
}

function Plugins({ engine }: { engine: string }) {
  const [data, setData] = useState<Listing>();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [repository, setRepository] = useState("");
  const [changes, setChanges] = useState<Record<string, Values>>({});
  const [checks, setChecks] = useState<Record<string, Health>>({});
  const admin = settingsAreEditable() && data?.admin;
  const request = async (method: string, body?: unknown, repo = "") => {
    const url = new URL("/api/settings/plugins", engine);
    if (repo) url.searchParams.set("repository", repo);
    const response = await fetch(url, {
      method,
      cache: "no-store",
      headers: { "content-type": "application/json", "x-paws-csrf": readCsrfToken(document) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Cannot load plugins.");
    return result;
  };
  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setNote("");
    setError("");
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Try again.");
    } finally {
      setBusy(false);
    }
  };
  const load = async (repo: string) => {
    const next: Listing = await request("GET", undefined, repo);
    setData(next);
    setChanges({});
    setRepository(repo);
  };
  useEffect(() => {
    void run(() => load(""));
  }, [engine]);
  const dirty = Object.keys(changes).length > 0;
  const save = () =>
    run(async () => {
      if (!data) return;
      let { entries } = data;
      const open = { ...changes };
      // Why: Each plugin saves alone. When one is refused, the saved ones stay saved and the other changes stay open.
      for (const [id, values] of Object.entries(changes)) {
        const { revision: expectedRevision } = entries.find((p) => p.id === id)!;
        const { revision } = await request("PUT", { id, expectedRevision, values });
        entries = entries.map((p) => (p.id === id ? { ...p, revision, workspace: values } : p));
        delete open[id];
        setData({ ...data, entries });
        setChanges({ ...open });
      }
      await load(repository);
      setChecks({});
      setNote("Settings saved.");
    });
  const bind = (id: string, slot: string, version: number, secret?: string) =>
    run(async () => {
      await request(secret ? "POST" : "DELETE", { id, slot, version, secret });
      setChecks({});
      await load(repository);
      setNote(secret ? "Credential saved." : "Credential removed.");
    });
  return (
    <div data-design-primitive="">
      {error && (
        <p role="alert">
          {error}{" "}
          <button
            className="btn compact"
            disabled={busy}
            onClick={() => void run(() => load(repository))}
          >
            Reload
          </button>
        </p>
      )}
      {note && <p role="status">{note}</p>}
      {!data && busy && <p role="status">Loading plugins…</p>}
      {data && (
        <>
          {!admin && (
            <p className="ds-hint">View only. Ask a workspace admin to change these settings.</p>
          )}
          {data.repositories.length > 0 && (
            <SettingsRow
              label="Effective settings"
              hint="Choose a repository to see overrides from .agents/paws.yaml on main."
              controlId="plugin-repository"
            >
              <select
                id="plugin-repository"
                value={repository}
                disabled={busy || dirty}
                onChange={(e) => void run(() => load(e.target.value))}
              >
                <option value="">Workspace defaults</option>
                {data.repositories.map((name) => (
                  <option key={name}>{name}</option>
                ))}
              </select>
            </SettingsRow>
          )}
          {data.entries.length === 0 && (
            <p className="settings-empty">No additional plugins are installed.</p>
          )}
          {data.entries.map((p) => {
            const values = changes[p.id] ?? p.workspace;
            const health = checks[p.id];
            return (
              <section key={p.id}>
                <SettingsSection>{p.id}</SettingsSection>
                <p className="ds-hint">
                  Version {p.version}
                  {p.schemaVersion !== undefined ? " · Settings version " + p.schemaVersion : ""}
                </p>
                {!p.schema && <p className="ds-hint">This plugin has no workspace settings.</p>}
                {Object.entries((p.schema && p.schema.properties) || {}).map(([key, s]) => {
                  const source = p.sources[key];
                  const inherited = source === "trusted-main";
                  const label = labelFor(key, s);
                  const hint = inherited
                    ? "Set on main at " +
                      p.mainCommit?.slice(0, 8) +
                      ". Edit the repository file to change this value."
                    : Object.hasOwn(values, key)
                      ? "Workspace setting"
                      : Object.hasOwn(p.defaults, key)
                        ? "Plugin default"
                        : "Not set";
                  const change = (value: unknown) => {
                    const next = { ...values };
                    if (value === undefined) delete next[key];
                    else next[key] = value;
                    setChanges({ ...changes, [p.id]: next });
                  };
                  return (
                    <SettingsRow
                      key={key}
                      label={label}
                      hint={[s?.description, hint].filter(Boolean).join(" ")}
                    >
                      <fieldset disabled={!admin || busy || inherited} className="min-w-0">
                        <Field
                          label={label}
                          schema={s}
                          value={
                            inherited
                              ? p.effective[key]
                              : Object.hasOwn(values, key)
                                ? values[key]
                                : p.defaults[key]
                          }
                          set={change}
                        />
                        {admin && !inherited && Object.hasOwn(values, key) && (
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
                {p.bindings.map((slot) => (
                  <SettingsRow
                    key={slot.id}
                    label={slot.id}
                    hint={
                      slot.version
                        ? "Connected. Paws never displays a saved credential."
                        : "Not connected."
                    }
                  >
                    {admin && (
                      <form
                        className="settings-panel-actions"
                        onSubmit={(event) => {
                          event.preventDefault();
                          const input = event.currentTarget.querySelector("input")!;
                          const secret = input.value.trim();
                          input.value = "";
                          if (secret) void bind(p.id, slot.id, slot.version, secret);
                        }}
                      >
                        <input
                          type="password"
                          aria-label={slot.id}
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
                            onClick={() => void bind(p.id, slot.id, slot.version)}
                          >
                            Remove
                          </button>
                        )}
                      </form>
                    )}
                  </SettingsRow>
                ))}
                {p.canCheck && (
                  <SettingsRow
                    label="Health"
                    hint={health ? labels[health.state] : "Not checked yet"}
                  >
                    {health?.facts.map(({ name, text }, i) => (
                      <p key={i}>
                        {name} · {text}
                      </p>
                    ))}
                    {admin && (
                      <button
                        className="btn compact"
                        disabled={busy || dirty}
                        onClick={() =>
                          void run(async () => {
                            const result = await request("POST", { id: p.id });
                            setChecks({ ...checks, [p.id]: result });
                          })
                        }
                      >
                        Check now
                      </button>
                    )}
                  </SettingsRow>
                )}
              </section>
            );
          })}
          {admin && dirty && (
            <div className="settings-panel-actions">
              <button className="btn primary" disabled={busy} onClick={() => void save()}>
                Save settings
              </button>
              <button className="btn" disabled={busy} onClick={() => setChanges({})}>
                Discard
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

export function mountPlugins(root: HTMLElement, engine: string) {
  renderMarkup(root, <Plugins engine={engine} key={workspaceReader()} />, { preserveEdits: false });
}
