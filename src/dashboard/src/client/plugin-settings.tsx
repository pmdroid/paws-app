import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { journalCaught } from "../journal";
import { CodeHostRepositories } from "./code-host-page";
import { PluginLog, PluginRemoval } from "./plugin-log";
import {
  PluginActionBar,
  PluginFacts,
  stateLabels,
  type PluginAction,
  type PluginStatus as PluginConnection,
} from "./plugin-actions";
import { Field, shownFields, valueText, type FormPart, type Values } from "./plugin-fields";
import { pluginKindLabel } from "./plugin-groups";
import { RepositoryValues, type OwnValues, type RepositoryPart } from "./plugin-own-values";
import { openPluginsWithNote, pluginSettingsRequest } from "./plugin-requests";
import { PluginSecrets, typedSecrets, type SecretSlot } from "./plugin-secrets";
import {
  healthDetail,
  PluginHealthState,
  pluginState,
  WorkspaceSwitch,
  usePluginHealth,
  type PluginHealthList,
  type PluginSummary,
  type WorkspaceSwitches,
} from "./plugin-state";
import { RestartPaws } from "./restart-paws";
import { routeHref } from "./route";
import type { createRunnerVmKeys } from "./runner-vm-keys";
import { settingsAreEditable } from "./settings-pages";
import { renderMarkup } from "./theme";
import { SettingsRow, SettingsSection, StatusGlyph } from "./ui/design";
import { workspaceReader } from "./workspace-identity";

type Entry = PluginSummary &
  FormPart & {
    version: string;
    schemaVersion?: number;
    restartRequired: boolean;
    repositoryKeys: string[];
    canEdit: boolean;
    /* Why: The plugin stores its settings itself, so only its running code can show them. */
    ownSettings?: boolean;
    problem?: string;
    secrets?: { id: string; label: string; help?: string }[];
    revision: number;
    workspace: Values;
    bindings: SecretSlot[];
    canCheck: boolean;
    status?: PluginConnection;
    actions?: PluginAction[];
    presets?: { id: string; label: string; help?: string; values: Values }[];
    links?: { label: string; url: string }[];
    copy?: { id: string; label: string; value: string | null }[];
    member?: object;
    repository?: RepositoryPart;
  };
type Listing = {
  admin: boolean;
  entries: Entry[];
  repositories?: string[];
  switches?: WorkspaceSwitches;
};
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
  state: keyof typeof stateLabels;
  facts: { name: string; text: string }[];
};
type Connection = ReturnType<typeof createRunnerVmKeys>;
type Run = (action: () => Promise<void>) => Promise<void>;

function PluginHead({ plugin, name }: { plugin: Entry | undefined; name: string }) {
  return (
    <header className="settings-head">
      <div>
        <a href={routeHref({ view: "workspace", page: "plugins" })}>Plugins</a>
        <h1>{plugin?.label ?? name}</h1>
        {plugin && (
          <p className="settings-lede">
            {pluginKindLabel(plugin.id.split(":")[0]!)} · Version {plugin.version}
            {plugin.package && ` · ${plugin.package}`}
          </p>
        )}
      </div>
    </header>
  );
}

function PluginStatus({
  engine,
  plugin,
  data,
  admin,
  health,
  checked,
  reload,
}: {
  engine: string;
  plugin: Entry;
  data: Listing;
  admin: boolean;
  health: PluginHealthList | null | undefined;
  checked: Health | undefined;
  reload: () => Promise<void>;
}) {
  const { id } = plugin;
  const { glyph, label, reason, works } = pluginState(plugin, data.switches);
  return (
    <>
      <SettingsRow label="State" hint={reason}>
        <div className="settings-panel-actions">
          <StatusGlyph state={glyph} label={label} />
          <WorkspaceSwitch
            id={id}
            engine={engine}
            switches={data.switches}
            admin={admin}
            onChange={reload}
          />
        </div>
      </SettingsRow>
      <SettingsRow
        label="Health"
        hint={checked ? stateLabels[checked.state] : works && healthDetail(id, health)}
      >
        {checked ? (
          checked.facts.map((fact, i) => (
            <p key={i}>
              {fact.name} · {fact.text}
            </p>
          ))
        ) : (
          <PluginHealthState id={id} works={works} health={health} />
        )}
      </SettingsRow>
      <PluginFacts status={plugin.status} />
    </>
  );
}

function CopyRow({ label, value }: { label: string; value: string | null }) {
  const address = useRef<HTMLInputElement>(null);
  const [note, setNote] = useState("");
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value!);
      setNote("Copied.");
    } catch (error) {
      journalCaught(error, "plugin-settings.copy", null);
      address.current?.select();
      setNote("Your browser didn’t let Paws copy it. It is selected, so you can copy it.");
    }
  };
  return (
    <SettingsRow
      label={label}
      hint={value === null ? "Shows here once Paws has a public address for it." : undefined}
    >
      {value !== null && (
        <>
          <input ref={address} aria-label={label} readOnly value={value} />
          <button
            className="btn compact"
            type="button"
            aria-label={`Copy ${label}`}
            onClick={() => void copy()}
          >
            Copy
          </button>
        </>
      )}
      <p className="ds-hint empty:hidden" role="status">
        {note}
      </p>
    </SettingsRow>
  );
}

function PluginAddresses({ links = [], copy = [] }: Pick<Entry, "links" | "copy">) {
  if (!links.length && !copy.length) return null;
  return (
    <section aria-label="Links and addresses">
      <SettingsSection>Links and addresses</SettingsSection>
      {links.length > 0 && (
        <SettingsRow label="Links">
          <div className="settings-links">
            {links.map(({ label, url }) => (
              <a key={url} href={url} target="_blank" rel="noopener noreferrer">
                {label}
              </a>
            ))}
          </div>
        </SettingsRow>
      )}
      {copy.map(({ id, label, value }) => (
        <CopyRow key={id} label={label} value={value} />
      ))}
    </section>
  );
}

/* Invariant: A preset only fills the form. Save is a step of its own. */
function PluginPresets({
  presets,
  disabled,
  chosen,
  choose,
}: {
  presets: NonNullable<Entry["presets"]>;
  disabled: boolean;
  chosen: string;
  choose: (id: string) => void;
}) {
  const id = useId();
  const preset = presets.find((entry) => entry.id === chosen);
  return (
    <SettingsRow
      label="Fill in for …"
      controlId={id}
      hint={[preset?.help, "Fills the settings below. Nothing is saved until you save."]
        .filter(Boolean)
        .join(" ")}
    >
      <select
        id={id}
        aria-describedby={`${id}-hint`}
        disabled={disabled}
        value={chosen}
        onChange={(event) => choose(event.currentTarget.value)}
      >
        <option value="" disabled>
          Choose a preset
        </option>
        {presets.map(({ id: value, label }) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </select>
    </SettingsRow>
  );
}

function PluginSettings({
  engine,
  plugin,
  admin,
  busy,
  dirty,
  changes,
  setChanges,
  save,
  discard,
}: {
  engine: string;
  plugin: Entry;
  admin: boolean;
  busy: boolean;
  dirty: boolean;
  changes: Values | undefined;
  setChanges: (values: Values) => void;
  save: () => void;
  discard: () => void;
}) {
  const [preset, setPreset] = useState("");
  const fields = shownFields(plugin);
  const presets = plugin.presets ?? [];
  const values = changes ?? plugin.workspace;
  const canChange = admin && plugin.canEdit;
  const [kind] = plugin.id.split(":");
  const connects = kind === "issue-provider";
  return (
    <section aria-label="Settings">
      <SettingsSection>Settings</SettingsSection>
      {plugin.problem && (
        <p role={admin ? "alert" : undefined}>
          {admin ? plugin.problem : "A workspace admin has to check these settings."}
        </p>
      )}
      {!admin && fields.length > 0 && (
        <p className="ds-hint">View only. Ask a workspace admin to change these settings.</p>
      )}
      {admin && !plugin.canEdit && !plugin.problem && (
        <p className="ds-hint">The operator of this Paws manages these settings.</p>
      )}
      {canChange && plugin.restartRequired && (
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
      {plugin.ownSettings ? (
        <p className="settings-empty">
          This plugin stores its settings itself, so they show only while it runs. They are kept.
        </p>
      ) : (
        fields.length === 0 &&
        !plugin.secrets?.length &&
        !plugin.bindings.length &&
        !plugin.repository && (
          <p className="settings-empty">
            This plugin has no settings.
            {connects && admin && !plugin.actions?.length && (
              <>
                {" "}
                Connect it under{" "}
                <a href={routeHref({ view: "workspace", page: "integrations" })}>Integrations</a>.
              </>
            )}
          </p>
        )
      )}
      {canChange && fields.length > 0 && presets.length > 0 && (
        <PluginPresets
          presets={presets}
          disabled={busy}
          chosen={changes ? preset : ""}
          choose={(id) => {
            setPreset(id);
            setChanges({ ...values, ...presets.find((entry) => entry.id === id)?.values });
          }}
        />
      )}
      {fields.map(({ key, schema, label: name, help, scope }) => {
        const others =
          scope === "member"
            ? "Counts for each member without a choice of their own."
            : scope === "repository" && "Counts for each repository without a value of its own.";
        const label = others ? `${name}: workspace default` : name;
        const source = Object.hasOwn(values, key)
          ? scope === "installation"
            ? "Applies to every workspace of this Paws."
            : "Workspace setting."
          : Object.hasOwn(plugin.defaults, key)
            ? "Plugin default."
            : "Not set.";
        const own =
          plugin.repositoryKeys.includes(key) &&
          "A repository can set its own value in .agents/paws.yaml.";
        const value = Object.hasOwn(values, key) ? values[key] : plugin.defaults[key];
        const change = (next: unknown) => {
          setPreset("");
          const { [key]: _old, ...rest } = values;
          setChanges(next === undefined ? rest : { ...values, [key]: next });
        };
        return (
          <SettingsRow
            key={key}
            label={label}
            hint={[help, others, source, own].filter(Boolean).join(" ")}
          >
            {canChange ? (
              <fieldset disabled={busy} className="min-w-0">
                <Field label={label} schema={schema} value={value} set={change} />
                {Object.hasOwn(values, key) && (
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
            ) : (
              <span data-plugin-value={key}>{valueText(schema, value)}</span>
            )}
          </SettingsRow>
        );
      })}
      {canChange && (dirty || plugin.problem) && (
        <div className="settings-panel-actions">
          <button className="btn primary" disabled={busy} onClick={save}>
            Save settings
          </button>
          <button className="btn" disabled={busy || !dirty} onClick={discard}>
            Discard
          </button>
        </div>
      )}
    </section>
  );
}

/* Invariant: Every plugin's page has the same order: head, status, buttons, addresses, secrets, settings, repositories, log and removal. */
function PluginPage({
  engine,
  id,
  head,
  status,
  connection,
  open,
}: {
  engine: string;
  id: string;
  head: HTMLElement;
  status: HTMLElement;
  connection: Connection;
  open: (path: string) => void;
}) {
  const [data, setData] = useState<Listing>();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [changes, setChanges] = useState<Values>();
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const [checked, setChecked] = useState<Health>();
  const pending = useRef(changes);
  pending.current = changes;
  const health = usePluginHealth(engine, data);
  const [kind, name = id] = id.split(":");
  const plugin = data?.entries.find((entry) => entry.id === id);
  const admin = settingsAreEditable() && data?.admin === true;
  const request = (method: string, body?: unknown) => pluginSettingsRequest(engine, method, body);
  const run: Run = async (action) => {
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
  /* Invariant: A form that stays as it is keeps the revision it started from, so a save still finds out that someone else saved. */
  const load = async (keep?: "form" | "secrets") => {
    const next: Listing = await request("GET");
    if (!next.entries.some((entry) => entry.id === id)) {
      const known = next.switches?.entries.find((entry) => entry.id === id)?.label;
      openPluginsWithNote(open, `${known ?? name} isn’t installed.`);
      return;
    }
    if (keep === "form")
      return setData((current) => {
        const before = pending.current && current?.entries.find((entry) => entry.id === id);
        if (!before) return next;
        const { revision, workspace } = before;
        return {
          ...next,
          entries: next.entries.map((entry) =>
            entry.id === id ? { ...entry, revision, workspace } : entry,
          ),
        };
      });
    setData(next);
    setChanges(undefined);
    setSecrets(keep ? keys : {});
  };
  useEffect(() => {
    void run(() => load());
  }, [engine]);
  // Why: These are saved together with the settings, because the plugin checks them together.
  const withSettings = admin && plugin?.canEdit ? (plugin.secrets ?? []) : [];
  const typed = Object.fromEntries(
    withSettings.flatMap(({ id: slot }) => {
      const value = secrets[slot]?.trim();
      return value ? [[slot, value]] : [];
    }),
  );
  const keys = typedSecrets(plugin?.bindings ?? [], secrets);
  const dirty = changes !== undefined || Object.keys(typed).length > 0;
  const type = (slot: string, value: string) =>
    setSecrets((current) => ({ ...current, [slot]: value }));
  const repositorySaved = (repository: string, next: OwnValues) =>
    setData(
      (current) =>
        current && {
          ...current,
          entries: current.entries.map((entry) =>
            entry.id === id && entry.repository
              ? {
                  ...entry,
                  repository: {
                    ...entry.repository,
                    rows: entry.repository.rows.map((row) =>
                      row.repository === repository ? { ...row, ...next } : row,
                    ),
                  },
                }
              : entry,
          ),
        },
    );
  const save = (current: Entry) =>
    run(async () => {
      await request("PUT", {
        id,
        expectedRevision: current.revision,
        values: changes ?? current.workspace,
        ...(Object.keys(typed).length ? { secrets: typed } : {}),
      });
      await load("secrets");
      setChecked(undefined);
      if (kind === "vm-provider") connection.reload();
      setNote(
        current.restartRequired ? "Settings saved. Restart Paws to apply them." : "Settings saved.",
      );
    });
  const bind = (slot: string, version: number, secret?: string) =>
    run(async () => {
      await request(secret ? "POST" : "DELETE", { id, slot, version, secret });
      setChecked(undefined);
      type(slot, "");
      await load("form");
      setNote(secret ? "Credential saved." : "Credential removed.");
    });
  return (
    <div data-design-primitive="">
      {createPortal(<PluginHead plugin={plugin} name={name} />, head)}
      {data &&
        plugin &&
        createPortal(
          <div data-design-primitive="">
            <PluginStatus
              engine={engine}
              plugin={plugin}
              data={data}
              admin={admin}
              health={health}
              checked={checked}
              reload={() => run(() => load())}
            />
            <PluginActionBar
              engine={engine}
              pluginId={id}
              actions={plugin.actions ?? []}
              form={
                admin
                  ? {
                      ...(changes && { values: changes }),
                      ...(Object.keys(keys).length > 0 && { secrets: keys }),
                    }
                  : undefined
              }
              unsaved={dirty || Object.keys(keys).length > 0}
              disabled={busy}
              done={() => run(() => load("form"))}
            >
              {admin && plugin.canCheck && (
                <button
                  className="btn compact"
                  type="button"
                  disabled={busy || dirty}
                  onClick={() => void run(async () => setChecked(await request("POST", { id })))}
                >
                  {id.startsWith("agent-tool:") ? "Test and refresh tools" : "Check now"}
                </button>
              )}
            </PluginActionBar>
          </div>,
          status,
        )}
      {error && (
        <p role="alert">
          {error}{" "}
          <button className="btn compact" disabled={busy} onClick={() => void run(() => load())}>
            Reload
          </button>
        </p>
      )}
      {note && <p role="status">{note}</p>}
      {!data && busy && <p role="status">Loading the plugin’s settings…</p>}
      {data && plugin && (
        <div data-plugin-settings="">
          <PluginAddresses links={plugin.links} copy={plugin.copy} />
          <PluginSecrets
            withSettings={withSettings}
            bindings={plugin.bindings}
            admin={admin}
            busy={busy}
            typed={secrets}
            type={type}
            save={(slot, version, secret) => void bind(slot, version, secret)}
            removeLabel={kind === "agent-tool" ? "Remove key" : "Remove"}
          />
          <PluginSettings
            engine={engine}
            plugin={plugin}
            admin={admin}
            busy={busy}
            dirty={dirty}
            changes={changes}
            setChanges={setChanges}
            save={() => void save(plugin)}
            discard={() => {
              setChanges(undefined);
              setSecrets(keys);
            }}
          />
          {admin && <CodeHostRepositories id={id} />}
          {plugin.repository && (
            <RepositoryValues
              engine={engine}
              pluginId={id}
              part={plugin.repository}
              admin={admin}
              onSaved={repositorySaved}
              reload={() => load("form")}
            />
          )}
          {plugin.member && (
            <p className="ds-hint">
              What each person sets for themselves is under{" "}
              <a href={routeHref({ view: "settings", page: "connections" })}>
                Settings › Connections
              </a>
              .
            </p>
          )}
          {(kind === "agent-tool" || kind === "secrets-provider") && (
            <RepositoryAccess
              key={plugin.revision}
              engine={engine}
              repositories={data.repositories ?? []}
            />
          )}
          {admin && <PluginLog engine={engine} id={id} revision={data} />}
          {admin && plugin.package && <PluginRemoval engine={engine} plugin={plugin} open={open} />}
        </div>
      )}
    </div>
  );
}

/* Why: The VM provider's connection paints its own markup between the status and the settings, so each part has its own place on the page. */
export function mountPluginPage(
  root: HTMLElement,
  engine: string,
  connection: Connection,
  open: (path: string) => void,
) {
  const id = root.dataset.plugin!;
  const [kind, name] = id.split(":");
  const head = document.querySelector<HTMLElement>("#plugin-head");
  const status = document.querySelector<HTMLElement>("#plugin-status");
  if (!head || !status) return;
  const provider = document.querySelector<HTMLElement>("#plugin-connection");
  if (provider && kind === "vm-provider") connection.mount(provider, engine, name);
  renderMarkup(
    root,
    <PluginPage
      engine={engine}
      id={id}
      head={head}
      status={status}
      connection={connection}
      open={open}
      key={`${workspaceReader()} ${id}`}
    />,
    { preserveEdits: false },
  );
}
