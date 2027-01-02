import { personalSignIn, workspacePays } from "./settings-pages";
import { loadAgents } from "./agents";
import type { InstalledAgent } from "../agents";
import type { ViewStatus } from "./issue-tracker";
import { ArrowLeft, ArrowRight, CircleCheck } from "lucide-react";
import { SetupEditor, guidedPlugin, type SetupAction } from "./plugin-setup";
import { TrackerLinks } from "./registration-links";
import { SETUP_PROVIDERS } from "../../../plugins/shipped";
import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { journalCaught } from "../journal";
import { AgentDefaultProvider, type DefaultProvider } from "./agent-provider";
import { CodeHostSetupPart } from "./code-host-page";
import { NewIssuePlace } from "./new-issue-place";
import { ProbeCollections } from "./probe-collections";
import { ProviderBilling } from "./provider-billing";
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
import { RepositoryValues, type RepositoryPart, type SavedValues } from "./plugin-own-values";
import {
  openPluginsWithNote,
  pluginPackagesRequest,
  pluginSettingsRequest,
} from "./plugin-requests";
import { PluginSecrets, typedSecrets, type SecretSlot } from "./plugin-secrets";
import {
  eventLabel,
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
import { ago } from "./format";
import { routeHref, pluginHref } from "./route";
import { renderMarkup } from "./theme";
import { SettingsRow, SettingsSection, SettingsFold, StatusGlyph } from "./ui/design";
import { workspaceReader } from "./workspace-identity";
import { PluginWorksWith, takeAddedEntry, type WorkLine } from "./plugin-works-with";
import { Button } from "./ui/button";

export type Entry = PluginSummary &
  FormPart & {
    version: string;
    schemaVersion?: number;
    restartRequired: boolean;
    repositoryKeys: string[];
    canEdit: boolean;
    /* Why: The plugin stores its settings itself, so only its running code can show them. */
    ownSettings?: boolean;
    problem?: string;
    /* Why: The newest event that an extension could not take. */
    lastFailure?: { event: string; at: number; reason: string; again: boolean };
    secrets?: { id: string; label: string; help?: string }[];
    revision: number;
    workspace: Values;
    bindings: SecretSlot[];
    canCheck: boolean;
    servers?: boolean;
    probeFolders?: { id: string; label: string }[];
    status?: PluginConnection;
    actions?: PluginAction[];
    presets?: { id: string; label: string; help?: string; values: Values }[];
    links?: { label: string; url: string }[];
    copy?: { id: string; label: string; value: string | null }[];
    member?: object;
    /* Why: Only a coding agent has one. */
    defaultProvider?: DefaultProvider;
    repository?: RepositoryPart;
    /* Why: Only an admin gets it, and only from a plugin that names others. */
    worksWith?: WorkLine[];
  };
type Listing = {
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
export type Run = (action: () => Promise<void>) => Promise<void>;

function PluginHead({ plugin, name }: { plugin: Entry | undefined; name: string }) {
  return (
    <header className="settings-head">
      <a className="btn compact" href={routeHref({ view: "workspace", page: "plugins" })}>
        <ArrowLeft size={15} aria-hidden="true" /> All plugins
      </a>
      <h1 className="sr-only">{plugin?.label ?? name}</h1>
    </header>
  );
}

function PluginConnections({
  engine,
  plugin,
  entries,
}: {
  engine: string;
  plugin: Entry;
  entries: Entry[];
}) {
  const [kind, agent] = plugin.id.split(":");
  const provider = plugin.defaultProvider;
  const [installed, setInstalled] = useState<InstalledAgent>();
  useEffect(() => {
    if (!provider) return;
    let active = true;
    void loadAgents(engine).then((result) => {
      if (active) setInstalled(result?.agents.find((a) => a.id === agent));
    });
    return () => {
      active = false;
    };
  }, [engine, agent, provider]);
  const models = installed?.models;
  const current = provider?.choices.find((p) => p.id === provider.current);
  const users = entries.filter((p) =>
    p.defaultProvider?.choices.some((choice) => "inference-provider:" + choice.id === plugin.id),
  );
  if (!provider && kind !== "inference-provider") return null;
  return (
    <>
      {current && entries.some((p) => p.id === "inference-provider:" + current.id) && (
        <SettingsRow
          label="Inference provider"
          help="The repository selects the agent and model. Its provider in .agents/paws.yaml overrides this default."
        >
          <a className="ws-link" href={pluginHref("inference-provider:" + current.id)}>
            Provider settings <ArrowRight size={14} />
          </a>
        </SettingsRow>
      )}
      {!!models?.length && (
        <SettingsFold label="Supported models" value={String(models.length)}>
          {models.map((model) => (
            <SettingsRow key={model.id} label={model.label} hint={model.efforts.join(" · ")}>
              <code>{model.id}</code>
            </SettingsRow>
          ))}
        </SettingsFold>
      )}
      {users.length > 0 && (
        <>
          <SettingsSection>Compatible coding agents</SettingsSection>
          {users.map((user) => (
            <SettingsRow
              key={user.id}
              label={user.label}
              hint={
                user.defaultProvider?.current === agent
                  ? "Default provider"
                  : "Available in paws.yaml"
              }
            >
              <a className="ws-link" href={pluginHref(user.id)}>
                Agent settings <ArrowRight size={14} />
              </a>
            </SettingsRow>
          ))}
        </>
      )}
      <SettingsSection>Payment</SettingsSection>
      <SettingsRow label="New work">
        <span>{workspacePays() ? "Workspace pays" : "Personal sign-in"}</span>
        <a className="ws-link" href={routeHref({ view: "workspace", page: "required-accounts" })}>
          Accounts &amp; payment <ArrowRight size={14} />
        </a>
        {personalSignIn() && (
          <a className="ws-link" href={routeHref({ view: "settings", page: "agent-accounts" })}>
            Your agent accounts <ArrowRight size={14} />
          </a>
        )}
      </SettingsRow>
      {kind === "inference-provider" && agent && (
        <ProviderBilling key={agent} engine={engine} provider={agent} />
      )}
    </>
  );
}

function LastFailure({ failure }: { failure: Entry["lastFailure"] }) {
  if (!failure) return null;
  const { event, at, reason, again } = failure;
  const when = ago(new Date(at).toISOString(), new Date().toISOString());
  return (
    <SettingsRow
      label="Last failure"
      hint={`${eventLabel(event)}, ${when}. ${again ? "Paws tries it again." : "Paws doesn’t try it again."}`}
    >
      <p>{reason}</p>
    </SettingsRow>
  );
}

function TurnOnAgain({
  engine,
  plugin,
  reload,
}: {
  engine: string;
  plugin: Entry;
  reload: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const turnOn = async () => {
    setBusy(true);
    setError("");
    try {
      await pluginPackagesRequest(engine, "PATCH", { package: plugin.package });
      await reload();
    } catch (caught) {
      journalCaught(caught, "plugin-settings.turnOnAgain", null);
      setError(caught instanceof Error ? caught.message : "Try again.");
    }
    setBusy(false);
  };
  return (
    <SettingsRow
      label="Try this version again"
      hint="Paws turns the plugin off again if it still keeps Paws from working."
    >
      <Button variant="outline" disabled={busy} onClick={() => void turnOn()}>
        Turn on again
      </Button>
      {error && <p role="alert">{error}</p>}
    </SettingsRow>
  );
}

function PluginStatus({
  engine,
  plugin,
  data,
  health,
  checked,
  reload,
  details,
}: {
  details: boolean;
  engine: string;
  plugin: Entry;
  data: Listing;
  health: PluginHealthList | null | undefined;
  checked: Health | undefined;
  reload: () => Promise<void>;
}) {
  const { id } = plugin;
  const { glyph, label, reason, works } = pluginState(plugin, data.switches);
  const changes = data.switches?.entries.find((entry) => entry.id === id)?.changes;
  return (
    <>
      <SettingsRow label={details ? "Workspace access" : "State"} hint={reason}>
        <div className="settings-panel-actions">
          <StatusGlyph state={glyph} label={label} />
          <WorkspaceSwitch id={id} engine={engine} switches={data.switches} onChange={reload} />
        </div>
      </SettingsRow>
      {plugin.state === "turned_off" && (
        <TurnOnAgain engine={engine} plugin={plugin} reload={reload} />
      )}
      {details && changes && (
        <SettingsRow
          label="Allow changes"
          hint={`Lets the coding agent use ${changes.tools.join(", ")} in repositories that name this plugin in paws.yaml.`}
        >
          <WorkspaceSwitch
            changes
            id={id}
            engine={engine}
            switches={data.switches}
            onChange={reload}
          />
        </SettingsRow>
      )}
      {(!details || plugin.canCheck || checked || health?.[id] || health === null) && (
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
      )}
      <LastFailure failure={plugin.lastFailure} />
      {details && plugin.defaultProvider && <SettingsSection>Models</SettingsSection>}
      {plugin.defaultProvider && (
        <AgentDefaultProvider
          engine={engine}
          agent={id.slice(id.indexOf(":") + 1)}
          label={plugin.label}
          provider={plugin.defaultProvider}
          saved={reload}
        />
      )}
      {details && (plugin.defaultProvider || id.startsWith("inference-provider:")) && (
        <PluginConnections engine={engine} plugin={plugin} entries={data.entries} />
      )}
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
      hint={
        value === null
          ? "Shows here once Paws has a public address for webhooks. Set PAWS_WEBHOOK_URL and restart Paws."
          : undefined
      }
    >
      {value !== null && (
        <>
          <input ref={address} aria-label={label} readOnly value={value} />
          <Button
            variant="outline"
            size="compact"
            aria-label={`Copy ${label}`}
            onClick={() => void copy()}
          >
            Copy
          </Button>
        </>
      )}
      <p className="ds-hint empty:hidden" role="status">
        {note}
      </p>
    </SettingsRow>
  );
}

function PluginAddresses({
  links = [],
  copy = [],
  id,
  webhooks,
}: Pick<Entry, "links" | "copy" | "id"> & { webhooks: boolean }) {
  const callback =
    id === SETUP_PROVIDERS.tracker.id
      ? copy.find((item) => item.id === "callback-url")?.value
      : null;
  const webhook = webhooks ? (copy.find((item) => item.id === "webhook-url")?.value ?? null) : null;
  if (!links.length && !copy.length) return null;
  return (
    <section aria-label="Links and addresses">
      <SettingsSection>Links and addresses</SettingsSection>
      {links.length > 0 && (
        <SettingsRow label="Links">
          <div className="settings-links">
            {links.map(({ label, url }, index) =>
              callback && index === 0 ? (
                <TrackerLinks
                  base={url}
                  key={url}
                  label={label}
                  callback={callback}
                  webhook={webhook}
                />
              ) : (
                <a key={url} href={url} target="_blank" rel="noopener noreferrer">
                  {label}
                </a>
              ),
            )}
          </div>
        </SettingsRow>
      )}
      {copy.map(({ id: copyId, label, value }) => (
        <CopyRow key={copyId} label={label} value={value} />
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
      help={[preset?.help, "A preset fills in the form. Review the values and save to apply them."]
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
  busy,
  dirty,
  changes,
  setChanges,
  save,
  discard,
}: {
  engine: string;
  plugin: Entry;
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
  const canChange = plugin.canEdit;
  if (
    (plugin.defaultProvider || plugin.id.startsWith("inference-provider:")) &&
    !fields.length &&
    !plugin.restartRequired &&
    !plugin.problem &&
    !plugin.ownSettings &&
    !plugin.secrets?.length &&
    !plugin.bindings.length
  )
    return null;
  return (
    <section aria-label="Settings">
      <SettingsSection>Settings</SettingsSection>
      {plugin.problem && <p role="alert">{plugin.problem}</p>}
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
        !plugin.repository && <p className="settings-empty">This plugin has no settings.</p>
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
            help={[help, others, own].filter(Boolean).join(" ")}
            hint={source}
          >
            {canChange ? (
              <fieldset disabled={busy} className="min-w-0">
                <Field label={label} schema={schema} value={value} set={change} />
                {Object.hasOwn(values, key) && (
                  <Button variant="ghost" size="compact" onClick={() => change(undefined)}>
                    Reset
                  </Button>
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
          <Button disabled={busy} onClick={save}>
            Save settings
          </Button>
          <Button variant="outline" disabled={busy || !dirty} onClick={discard}>
            Discard
          </Button>
        </div>
      )}
    </section>
  );
}

/* Invariant: Every plugin's page has the same order: head, status, buttons, addresses, secrets, settings, repositories, log and removal. */
export function PluginPage({
  engine,
  id,
  head,
  status,
  aside,
  summary,
  open,
  onSetupAction,
}: {
  engine: string;
  id: string;
  head?: HTMLElement;
  status?: HTMLElement;
  aside?: HTMLElement | null;
  summary?: (value: ViewStatus | null) => void;
  onSetupAction?: (action: SetupAction) => void;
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
  const health = usePluginHealth(engine, head ? data : undefined);
  const [kind, name = id] = id.split(":");
  const plugin = data?.entries.find((entry) => entry.id === id);
  const state = plugin && pluginState(plugin, data?.switches);
  const attention = checked
    ? checked.state !== "working"
    : health?.[id] && health[id]?.state !== "working";
  useEffect(() => {
    if (!summary || !plugin || !state) return;
    if (error || attention)
      summary({ tone: "warn", label: "Needs attention", detail: plugin.label });
    else if (changes || Object.values(secrets).some(Boolean))
      summary({ tone: "warn", label: "Unsaved changes", detail: plugin.label });
    else
      summary({
        tone: state.label === "Running" ? "ok" : state.label === "Off" ? "mute" : "warn",
        label: state.label,
        detail: plugin.label,
      });
    return () => summary(null);
  }, [summary, plugin, state?.label, error, attention, changes, secrets]);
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
  const read = async (keep?: "form" | "secrets"): Promise<Listing | undefined> => {
    const next: Listing = await request("GET");
    if (!next.entries.some((entry) => entry.id === id)) {
      const known = next.switches?.entries.find((entry) => entry.id === id)?.label;
      openPluginsWithNote(open, `${known ?? name} isn’t installed.`);
      return;
    }
    if (keep === "form") {
      setData((current) => {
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
      return next;
    }
    setData(next);
    setChanges(undefined);
    setSecrets(keep ? keys : {});
    return next;
  };
  const load = async (keep?: "form" | "secrets") => void (await read(keep));
  useEffect(() => {
    void run(async () => {
      const next = await read();
      const added = next && takeAddedEntry(id, next.entries);
      if (!added) return;
      if (added.changes) setChanges(added.changes);
      setNote(added.note);
    });
  }, [engine]);
  // Why: These are saved together with the settings, because the plugin checks them together.
  const withSettings = plugin?.canEdit ? (plugin.secrets ?? []) : [];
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
  const repositorySaved = (repository: string, next: SavedValues) =>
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
  if (!head && data && plugin && guidedPlugin(plugin)) {
    return (
      <SetupEditor
        engine={engine}
        plugin={plugin}
        onSetupAction={onSetupAction}
        load={() => load()}
      />
    );
  }
  return (
    <div data-design-primitive="">
      {aside &&
        plugin &&
        data &&
        createPortal(
          <>
            <section>
              <h2>{plugin.label}</h2>
              <dl className="ws-facts">
                <div>
                  <dt>Type</dt>
                  <dd>{pluginKindLabel(plugin.id.split(":")[0]!, plugin.check)}</dd>
                </div>
                <div>
                  <dt>Version</dt>
                  <dd>{plugin.version}</dd>
                </div>
                <div>
                  <dt>Status</dt>
                  <dd>
                    {state?.label === "Running" ? (
                      <span className="flag ok">
                        <CircleCheck size={14} />
                        {state.label}
                      </span>
                    ) : (
                      state?.label
                    )}
                  </dd>
                </div>
                <div>
                  <dt>Package changes</dt>
                  <dd>{plugin.restartRequired ? "Restart required" : "Apply immediately"}</dd>
                </div>
              </dl>
              {plugin.package && <p className="plugin-address">{plugin.package}</p>}
            </section>
            <section>
              <h2>Package</h2>
              <a
                className="ws-link"
                href={routeHref({ view: "workspace", page: "plugins" }) + "#packages"}
              >
                Manage packages <ArrowRight size={14} />
              </a>
            </section>
          </>,
          aside,
        )}
      {head && createPortal(<PluginHead plugin={plugin} name={name} />, head)}
      {data &&
        plugin &&
        (status
          ? (body: React.ReactNode) => createPortal(body, status)
          : (body: React.ReactNode) => body)(
          <div data-design-primitive="">
            <PluginStatus
              details={!!head}
              engine={engine}
              plugin={plugin}
              data={data}
              health={health}
              checked={checked}
              reload={() => run(() => load())}
            />
            <PluginActionBar
              engine={engine}
              pluginId={id}
              actions={plugin.actions ?? []}
              form={{
                ...(changes && { values: changes }),
                ...(Object.keys(keys).length > 0 && { secrets: keys }),
              }}
              unsaved={dirty || Object.keys(keys).length > 0}
              disabled={busy}
              done={() => run(() => load("form"))}
            >
              {plugin.canCheck && (
                <Button
                  variant="outline"
                  size="compact"
                  disabled={busy || dirty}
                  onClick={() => void run(async () => setChecked(await request("POST", { id })))}
                >
                  {plugin.servers ? "Test and refresh tools" : "Check now"}
                </Button>
              )}
            </PluginActionBar>
          </div>,
        )}
      {error && (
        <p role="alert">
          {error}{" "}
          <Button
            variant="outline"
            size="compact"
            disabled={busy}
            onClick={() => void run(() => load())}
          >
            Reload
          </Button>
        </p>
      )}
      {note && <p role="status">{note}</p>}
      {!data && busy && <p role="status">Loading the plugin’s settings…</p>}
      {data && plugin && (
        <div data-plugin-settings="">
          {!!plugin.worksWith?.length && (
            <PluginWorksWith
              engine={engine}
              plugin={id}
              lines={plugin.worksWith}
              switches={data.switches}
              busy={busy}
              run={run}
              reload={() => load("form")}
            />
          )}
          <PluginAddresses
            id={id}
            links={plugin.links}
            copy={plugin.copy}
            webhooks={(changes?.webhooks ?? plugin.workspace.webhooks) === true}
          />
          <PluginSecrets
            withSettings={withSettings}
            bindings={plugin.bindings}
            busy={busy}
            typed={secrets}
            type={type}
            save={(slot, version, secret) => void bind(slot, version, secret)}
            removeLabel={plugin.servers ? "Remove key" : "Remove"}
          />
          <PluginSettings
            engine={engine}
            plugin={plugin}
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
          <CodeHostSetupPart id={id} setup={!head} />
          {head && kind === "issue-provider" && plugin.canEdit && (
            <NewIssuePlace
              engine={engine}
              source={name}
              revision={data}
              saved={() => run(() => load("form"))}
            />
          )}
          {head && plugin.repository && (
            <RepositoryValues
              engine={engine}
              pluginId={id}
              part={plugin.repository}
              onSaved={repositorySaved}
              reload={() => load("form")}
            />
          )}
          {head && plugin.member && (
            <p className="ds-hint">
              What each person sets for themselves is under{" "}
              <a href={routeHref({ view: "settings", page: "connections" })}>
                Settings › Connections
              </a>
              .
            </p>
          )}
          {head && plugin.probeFolders && pluginState(plugin, data.switches).works && (
            <ProbeCollections
              key={plugin.revision}
              engine={engine}
              choices={[
                ...(data.repositories ?? []).map((repositoryId) => ({
                  id: repositoryId,
                  label: repositoryId,
                })),
                ...plugin.probeFolders,
              ]}
            />
          )}
          {head && !plugin.probeFolders && (plugin.servers || kind === "secrets-provider") && (
            <RepositoryAccess
              key={plugin.revision}
              engine={engine}
              repositories={data.repositories ?? []}
            />
          )}
          {head && <PluginLog engine={engine} id={id} revision={data} />}
          {head && plugin.package && <PluginRemoval engine={engine} plugin={plugin} open={open} />}
        </div>
      )}
    </div>
  );
}

export function mountPluginPage(
  root: HTMLElement,
  engine: string,
  open: (path: string) => void,
  summary?: (value: ViewStatus | null) => void,
) {
  const id = root.dataset.plugin!;
  const head = document.querySelector<HTMLElement>("#plugin-head");
  const status = document.querySelector<HTMLElement>("#plugin-status");
  if (!head || !status) return;
  renderMarkup(
    root,
    <PluginPage
      engine={engine}
      id={id}
      head={head}
      summary={summary}
      aside={root.closest(".ws-layout")?.querySelector<HTMLElement>("[data-ws-summary]")}
      status={status}
      open={open}
      key={`${workspaceReader()} ${id}`}
    />,
    { preserveEdits: false },
  );
}
