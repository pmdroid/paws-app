import { SettingsHelp } from "./ui/settings-help";
import { createPortal } from "react-dom";
import { personalSignIn } from "./settings-pages";
import { workspaceReader, localWorkspace } from "./workspace-identity";
import { routeHref, routePath } from "./route";
import { ArrowRight, ArrowLeft, PackagePlus } from "lucide-react";
import type { ViewStatus } from "./issue-tracker";
import { eventLabel, pluginState } from "./plugin-state";
import { Fragment, useEffect, useRef, useState } from "react";
import { journalCaught } from "../journal";
import { ProviderPicker, usualChoice, type AgentProviderChoice } from "./agent-provider";
import { pluginKindLabel } from "./plugin-groups";
import { DeleteDataChoice, removedNote } from "./plugin-log";
import { PluginList, type PluginSettingsListing } from "./plugin-list";
import { pluginPackagesRequest, pluginSettingsRequest, takePluginsNote } from "./plugin-requests";
import { renderMarkup } from "./theme";
import { Button } from "./ui/button";
import { RestartPaws } from "./restart-paws";
import { SettingsFold, SettingsRow, SettingsSection } from "./ui/design";

type Manifest = {
  detection?: string;
  package: string;
  version: string;
  id: string;
  kind: string;
  label: string;
  needs: string[];
  data?: { name: string; version: number }[];
};
type Parts = {
  check: boolean;
  programs: { name: string; version: string; hosts: string[] }[];
  events: string[];
  tools: { name: string; changes: boolean }[];
  skills: string[];
  data: string[];
  page: string | null;
  request: boolean;
  requests: boolean;
  signals: boolean;
  servers: boolean;
  triggers: string[];
  steps: {
    title: string;
    by: "code" | "helper" | "agent";
    outside: boolean;
    states: Says[];
  }[];
};
type Says = {
  name: string;
  means: "working" | "waiting" | "result" | "person" | "problem";
  line: string;
  /* Security: What may leave Paws of it, or null when the line names something private. */
  outside: string | null;
  detail: string | null;
  facts: { name: string; kind: "count" | "public" | "name" | "text" }[];
  who: "starter" | "team" | "admin" | "outside" | null;
};
const MEANS: Record<Says["means"], string> = {
  working: "while it works",
  waiting: "while it waits",
  result: "as its result",
  person: "when a person has to act",
  problem: "when it fails",
};
const WHO: Record<NonNullable<Says["who"]>, string> = {
  starter: "Whoever started it has to act.",
  team: "The team has to act.",
  admin: "An admin has to act.",
  outside: "Somebody outside of Paws has to act.",
};
const namesOf = (facts: Says["facts"], kinds: readonly string[]) =>
  new Intl.ListFormat("en").format(
    facts.filter(({ kind }) => kinds.includes(kind)).map(({ name }) => name),
  );
/* Why: An admin sees what a step may do before a workflow uses it. */
const STEPS_BY = {
  code: "",
  helper: "asks the background helpers",
  agent: "uses a coding agent on a virtual machine",
};
const stepText = ({ title, by, outside }: Parts["steps"][number]) => {
  const does = [STEPS_BY[by], outside && "changes something outside of Paws"].filter(Boolean);
  return title + (does.length ? ` (${does.join(", ")})` : "");
};
/* Security: An admin approves these words, and which facts in them may leave Paws. */
const sayings = ({ title, states }: Parts["steps"][number]) =>
  states.map(({ means, line, outside, detail: inside, facts, who }) => {
    const leaves = namesOf(facts, ["count", "public"]);
    const stays = namesOf(facts, ["name", "text"]);
    return [
      `“${title}” says ${MEANS[means]}: “${line}”.`,
      outside === null && "Other places see no words of it.",
      outside !== null && outside !== line && `Other places see “${outside}”.`,
      inside && `Inside Paws it adds “${inside}”.`,
      leaves && `May leave Paws: ${leaves}.`,
      stays && `Stays in Paws: ${stays}.`,
      who && WHO[who],
    ]
      .filter(Boolean)
      .join(" ");
  });
/* Why: A VM provider words the stages of its VMs. Paws says what they mean and what comes next. */
type VmWords = { stages: string[]; failures: Pick<Says, "line" | "who">[] };
const vmSayings = ({ stages, failures }: VmWords) => [
  ...(stages.length
    ? [`While it works on a VM, Paws says: ${stages.map((line) => `“${line}”`).join(", ")}.`]
    : []),
  ...failures.map(
    ({ line, who }) => `When a VM fails, Paws says: “${line}”.${who ? ` ${WHO[who]}` : ""}`,
  ),
];
type Preview = Manifest & {
  parts?: Parts;
  words?: VmWords;
  file?: ArrayBuffer;
  providers?: AgentProviderChoice[];
};
type Installed = Manifest & {
  automatic?: boolean;
  source: "npm" | "file" | "clone";
  sha256: string;
  /* Why: Paws can build this plugin again from the source that it runs from. */
  rebuildable: boolean;
  installedAt: number;
  /* Why: Only a plugin that keeps data has them. */
  rows?: number;
  state: "running" | "waiting_for_restart" | "failed" | "turned_off" | "off";
  problem: string | null;
};
type Moved = Omit<Manifest, "needs" | "version"> & {
  version: string | null;
  source: "npm" | "clone" | null;
  providers?: AgentProviderChoice[];
};
export type PluginListing = {
  canInstall: boolean;
  needsRestart: boolean;
  pluginsOff: boolean;
  plugins: Installed[];
  moved: Moved[];
  available: Moved[];
};

/* Why: An update keeps the version before it until the new one has started, so one package can have two rows. */
function newestPackages(plugins: readonly Installed[]): Installed[] {
  const newest = new Map<string, Installed>();
  for (const plugin of plugins.toSorted((a, b) => a.installedAt - b.installedAt))
    newest.set(plugin.package, plugin);
  return [...newest.values()].toSorted((a, b) => a.label.localeCompare(b.label));
}

function detail(plugin: Installed): string {
  const parts = [plugin.package, `version ${plugin.version}`];
  if (plugin.source === "file") parts.push("installed from a file");
  if (plugin.source === "clone") parts.push("built from this Paws’ source");
  if (plugin.automatic) parts.push("installed automatically");
  parts.push(`build ${plugin.sha256.slice(0, 12)}`);
  if (plugin.needs.length) parts.push(`needs ${plugin.needs.join(", ")}`);
  return [`${parts.join(" · ")}.`, plugin.detection].filter(Boolean).join(" ");
}

function abilities(parts: Parts): string[] {
  const { check, programs, events, tools, servers, skills, data, page } = parts;
  const { triggers, steps } = parts;
  const changes = tools.some((tool) => tool.changes);
  const list = tools.map((tool) => tool.name + (tool.changes ? " (changes things)" : ""));
  return [
    check && "It checks finished work.",
    ...programs.map(
      ({ name, version, hosts }) =>
        `It runs ${name} ${version}, ${hosts.length ? `which may reach ${new Intl.ListFormat("en").format(hosts)}` : "without internet access"}.`,
    ),
    events.length > 0 && `Paws tells it about: ${events.map(eventLabel).join(", ")}.`,
    tools.length > 0 && `Tools for agents: ${list.join(", ")}.`,
    changes && "Tools that change things stay off until an admin allows changes on its page.",
    servers && "It gives agents tools from the MCP servers that an admin adds on its page.",
    skills.length > 0 && `Skills for the coding agent: ${skills.join(", ")}.`,
    data.length > 0 && `It keeps data in Paws: ${data.join(", ")}.`,
    page !== null && `It adds the page “${page}”.`,
    parts.request && "It takes signed messages from another service at its own address.",
    parts.requests &&
      "It answers requests from outside at its own address, as the member who connected.",
    parts.signals && "It proposes or starts work from what it hears.",
    triggers.length > 0 && `Workflows can start with: ${triggers.join(", ")}.`,
    steps.length > 0 && `Steps for workflows: ${steps.map(stepText).join(", ")}.`,
    ...new Set(steps.flatMap(sayings)),
  ].filter((line) => line !== false);
}

/* Why: The manifests say which rows change their shape, so an admin knows it before the plugin's code runs. */
function converts(current: Installed | undefined, next: Preview): string | null {
  if (!current?.rows) return null;
  const changed = (next.data ?? []).filter(({ name, version }) =>
    current.data?.some((before) => before.name === name && before.version !== version),
  );
  if (!changed.length) return null;
  return `Paws converts the saved rows of ${changed.map(({ name }) => name).join(", ")} for this version. If a row can’t be converted, the new version doesn’t start and all rows stay as they are.`;
}

const SEVERAL_WORKSPACES =
  "This Paws has more than one workspace, so no single workspace can install it.";

function movedHint(plugin: PluginListing["moved"][number], canInstall: boolean): string {
  const state = "This plugin isn’t installed, so its work waits.";
  if (!canInstall) return `${state} ${SEVERAL_WORKSPACES}`;
  if (plugin.version === null) return `${state} Install ${plugin.package} from a file.`;
  return `${state} Install ${plugin.package} ${plugin.version}${plugin.source === "clone" ? ", built from this Paws’ source," : ""} to keep using it.`;
}

type Offered = Moved & { version: string };
type Wanted = Pick<Manifest, "package" | "version" | "label"> &
  Pick<Preview, "file" | "providers"> & { source?: Moved["source"]; provider?: string };

function offer({ version, source }: Moved): string {
  if (version === null) return "install it from a file";
  return `version ${version}${source === "clone" ? " · built from this Paws’ source" : ""}`;
}

const names = (plugins: readonly Moved[]) => plugins.map(({ label }) => label).join(", ");

function agentsHint(agents: readonly Offered[], canInstall: boolean): string {
  const packages = agents.length === 1 ? "its package" : "their packages";
  const state = `Work for ${names(agents)} waits until ${agents.length === 1 ? "its package is" : "their packages are"} installed.`;
  if (!canInstall) return `${state} ${SEVERAL_WORKSPACES}`;
  return `${state} Install ${packages}. Accounts, models and prices stay as they are.`;
}

type Summary = (status: ViewStatus | null) => void;
function PluginPackages({
  engine,
  open,
  summary,
  aside,
  actions,
}: {
  engine: string;
  open: (path: string) => void;
  summary?: Summary | undefined;
  aside: Element | null;
  actions: Element | null;
}) {
  const [manage, setManage] = useState(() => window.location.hash === "#packages");
  useEffect(() => {
    const change = () => setManage(window.location.hash === "#packages");
    window.addEventListener("hashchange", change);
    return () => window.removeEventListener("hashchange", change);
  }, []);

  const [data, setData] = useState<PluginListing>();
  const [settings, setSettings] = useState<PluginSettingsListing>();
  const [listError, setListError] = useState("");
  const [name, setName] = useState("");
  const [version, setVersion] = useState("");
  const [preview, setPreview] = useState<Preview>();
  const [picking, setPicking] = useState<Wanted[]>([]);
  const [picked, setPicked] = useState<Record<string, string>>({});
  const [removing, setRemoving] = useState("");
  const [deleteData, setDeleteData] = useState(false);
  const [busy, setBusy] = useState("");
  const [note, setNote] = useState(takePluginsNote);
  const [error, setError] = useState("");
  const pending = useRef(false);
  const versionField = useRef<HTMLInputElement>(null);

  const request = (method: string, body?: unknown, query = "") =>
    pluginPackagesRequest(engine, method, body, query);
  const run = async (what: string, action: () => Promise<void>) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(what);
    setNote("");
    setError("");
    try {
      await action();
    } catch (caught) {
      journalCaught(caught, "plugin-packages.run", null);
      setError(caught instanceof Error ? caught.message : "Try again.");
    } finally {
      pending.current = false;
      setBusy("");
    }
  };
  // Why: The list keeps its place and its last content while its answer fails, and the install form still works.
  const loadList = async () => {
    try {
      const next: PluginSettingsListing = await pluginSettingsRequest(engine, "GET");
      setSettings(next);
      setListError("");
      return next;
    } catch (caught) {
      journalCaught(caught, "plugin-packages.settings", null);
      setListError(caught instanceof Error ? caught.message : "Try again.");
    }
    return;
  };
  const load = async () => {
    const list = loadList();
    try {
      const next: PluginListing = await request("GET");
      setData(next);
      return { plugins: next.plugins, pages: (await list)?.entries };
    } finally {
      await list;
    }
  };
  useEffect(() => {
    const arrived = note;
    void run("Loading plugins…", async () => void (await load())).then(() => setNote(arrived));
  }, [engine]);

  useEffect(() => {
    if (!summary) return;
    const running = settings?.entries.filter((p) => pluginState(p, settings.switches).works).length;
    if (error || listError) summary({ tone: "warn", label: "Needs attention" });
    else if (data?.needsRestart) summary({ tone: "warn", label: "Restart needed" });
    else if (running !== undefined)
      summary({ tone: running ? "ok" : "mute", label: running + " running" });
    return () => summary(null);
  }, [settings, summary, data?.needsRestart, error, listError]);
  const look = () =>
    run("Checking the package…", async () => {
      const wanted = { package: name.trim(), version: version.trim() };
      setPreview((await request("POST", { ...wanted, preview: true })).preview);
    });
  // Security: Installs the bytes that were checked, even if the file on disk has changed since.
  const lookAt = (chosen: File) =>
    run("Checking the file…", async () => {
      setPreview(undefined);
      const file = await chosen.arrayBuffer();
      setPreview({ ...(await request("POST", file, "?preview=1")).preview, file });
    });
  const install = (...wanted: Wanted[]) =>
    run("Installing…", async () => {
      const done: string[] = [];
      const unchanged: string[] = [];
      const problems: string[] = [];
      for (const plugin of wanted)
        try {
          const answer = await request(
            "POST",
            plugin.file ?? {
              package: plugin.package,
              ...(plugin.source === "clone" ? { source: "clone" } : { version: plugin.version }),
              ...(plugin.provider && { provider: plugin.provider }),
            },
            plugin.file && plugin.provider
              ? `?provider=${encodeURIComponent(plugin.provider)}`
              : undefined,
          );
          // Why: The source can have a newer version than the one the page showed.
          const label = `${plugin.label} ${answer.installed?.version ?? plugin.version}`;
          (answer.unchanged ? unchanged : done).push(label);
        } catch (caught) {
          journalCaught(caught, "plugin-packages.install", null);
          const problem = caught instanceof Error ? caught.message : "Try again.";
          problems.push(wanted.length === 1 ? problem : `${plugin.label}: ${problem}`);
        }
      setError(problems.join(" "));
      if (problems.length === 0) {
        setPreview(undefined);
        setPicking([]);
        setName("");
        setVersion("");
      }
      const isNew = wanted.length === 1 && !isInstalled(wanted[0]!);
      const { plugins, pages } = await load();
      // Why: A plugin that needs others shows what is left to set up, so its page opens at once.
      const page = isNew && pages?.find((entry) => entry.package === wanted[0]!.package);
      if (done.length === 1 && page && page.worksWith?.length)
        return open(routePath({ view: "workspace", page: "plugins", plugin: page.id }));
      if (unchanged.length > 0) setNote(`${unchanged.join(", ")} is up to date.`);
      if (done.length === 0) return;
      const installed = done.join(", ");
      const [are, them] = done.length === 1 ? ["is", "it"] : ["are", "them"];
      const waits = newestPackages(plugins).some(
        (entry) =>
          entry.state === "waiting_for_restart" &&
          wanted.some((plugin) => plugin.package === entry.package),
      );
      const next = waits
        ? `Restart Paws to start ${them}. You can install more before you restart.`
        : wanted.some(({ provider }) => provider)
          ? "Next, add the login or key under Settings › Agent accounts."
          : "";
      setNote(`${installed} ${are} installed. ${next}`.trim());
    });
  const isInstalled = (wanted: Wanted) =>
    data?.plugins.some((entry) => entry.package === wanted.package) === true;
  const providerOf = (wanted: Wanted) =>
    isInstalled(wanted) ? undefined : (picked[wanted.package] ?? usualChoice(wanted.providers));
  const ready = (plugin: Wanted) =>
    !plugin.providers?.length || isInstalled(plugin) || !!providerOf(plugin);
  const installPicked = (...wanted: Wanted[]) =>
    install(...wanted.map((plugin) => ({ ...plugin, provider: providerOf(plugin) })));
  // Why: Nothing is installed before the person has seen which provider comes along.
  const ask = (...wanted: Wanted[]) => {
    if (wanted.some(({ providers }) => providers?.length)) setPicking(wanted);
    else void install(...wanted);
  };
  const pickers = (wanted: readonly Wanted[]) =>
    wanted.map(
      (plugin) =>
        !!plugin.providers?.length &&
        !isInstalled(plugin) && (
          <ProviderPicker
            key={plugin.package}
            agent={plugin.label}
            choices={plugin.providers}
            picked={providerOf(plugin)}
            disabled={!!busy}
            pick={(id) => setPicked((current) => ({ ...current, [plugin.package]: id }))}
          />
        ),
    );
  const isPicking = (row: { package: string }) =>
    picking.some((plugin) => plugin.package === row.package);
  const pickRows = picking.length > 0 && (
    <section
      aria-label={`Install ${picking.map(({ label }) => label).join(", ")}`}
      data-provider-picker=""
    >
      {pickers(picking)}
      <div className="settings-panel-actions">
        <Button
          size="sm"
          type="button"
          disabled={!!busy || !picking.every(ready)}
          onClick={() => void installPicked(...picking)}
        >
          Install
        </Button>
        <Button
          variant="neutral"
          size="sm"
          type="button"
          disabled={!!busy}
          onClick={() => setPicking([])}
        >
          Cancel
        </Button>
      </div>
    </section>
  );
  const remove = (plugin: Installed) =>
    run("Removing…", async () => {
      setRemoving("");
      const { stops } = await request("DELETE", {
        package: plugin.package,
        ...(deleteData ? { deleteData } : {}),
      });
      await load();
      setNote(removedNote(plugin.label, stops));
    });

  const agents = (data?.moved ?? []).filter(
    (plugin): plugin is Offered => plugin.kind === "agent-provider" && plugin.version !== null,
  );
  const agentNames = names(agents);
  const installed = newestPackages(data?.plugins ?? []);
  const current = preview && installed.find((entry) => entry.package === preview.package);
  const restart = data?.canInstall && (
    <RestartPaws
      engine={engine}
      needed={data.needsRestart}
      hint={
        data.needsRestart
          ? "Your plugin changes apply after a restart. You can make more changes first."
          : "Starts Paws again with the same settings and plugins."
      }
      byHand={
        data.pluginsOff
          ? "Paws was started with PAWS_PLUGINS=off. To run plugins again, stop Paws and start it without that."
          : undefined
      }
    />
  );
  const active =
    settings?.entries.filter((p) => pluginState(p, settings.switches).works).length ?? 0;
  const off =
    settings?.entries.filter((p) => pluginState(p, settings.switches).label === "Off").length ?? 0;
  const togglePackages = (
    <Button
      data-packages-action=""
      type="button"
      variant="neutral"
      onClick={() => {
        window.location.hash = manage ? "catalog" : "packages";
        setManage(!manage);
      }}
    >
      {manage ? <ArrowLeft size={15} /> : <PackagePlus size={15} />}
      {manage ? "Back to plugins" : "Manage packages"}
    </Button>
  );
  const added = preview?.needs.filter((need) => !current?.needs.includes(need)) ?? [];
  return (
    <div data-design-primitive="" className="plugin-catalog">
      {aside &&
        settings &&
        data &&
        createPortal(
          <>
            <section>
              <h2>
                Packages
                {data.canInstall && (
                  <SettingsHelp
                    label="packages"
                    text="Review package permissions before installing a plugin. Some changes require a restart."
                  />
                )}
              </h2>
              <dl className="ws-facts">
                <div>
                  <dt>Active</dt>
                  <dd>{active}</dd>
                </div>
                <div>
                  <dt>Available to install</dt>
                  <dd>{data.available.length}</dd>
                </div>
                <div>
                  <dt>Disabled</dt>
                  <dd>{off}</dd>
                </div>
              </dl>
            </section>
            <section>
              <h2>Configuration</h2>
              <p>
                {localWorkspace()
                  ? "Manage your accounts in My settings."
                  : personalSignIn()
                    ? "Admins set allowed sign-in methods. Each member connects their own accounts."
                    : "The workspace manages payment for agent work."}{" "}
                Repository choices stay in Git.
              </p>
              <a className="ws-link" href={routeHref({ view: "repositories", id: null })}>
                Repository policies <ArrowRight size={14} />
              </a>
              {!localWorkspace() && (
                <a
                  className="ws-link"
                  href={routeHref({ view: "workspace", page: "required-accounts" })}
                >
                  Accounts &amp; payment <ArrowRight size={14} />
                </a>
              )}
              {personalSignIn() && (
                <a
                  className="ws-link"
                  href={routeHref({ view: "settings", page: "agent-accounts" })}
                >
                  Your agent accounts <ArrowRight size={14} />
                </a>
              )}
            </section>
            <section>
              <h2>Related</h2>
              <a
                className="ws-link"
                href={routeHref({ view: "workspace", page: "virtual-machines" })}
              >
                VM placement <ArrowRight size={14} />
              </a>
              {data.canInstall && !manage && (
                <a className="ws-link" href="#packages">
                  Install or remove plugins <ArrowRight size={14} />
                </a>
              )}
            </section>
          </>,
          aside,
        )}
      {data?.canInstall &&
        (actions ? (
          createPortal(togglePackages, actions)
        ) : (
          <div className="settings-head">{togglePackages}</div>
        ))}
      {error && <p role="alert">{error}</p>}
      {(busy || note) && <p role="status">{busy || note}</p>}
      {data?.needsRestart && restart}
      {listError && (
        <p role="alert">
          Paws can’t load the plugin list. {listError}{" "}
          <Button
            variant="neutral"
            size="sm"
            type="button"
            onClick={() => void run("Loading plugins…", async () => void (await loadList()))}
          >
            Try again
          </Button>
        </p>
      )}
      {data && !settings && !listError && <p className="settings-empty">Loading the list…</p>}
      <div hidden={manage && !!data?.canInstall} data-catalog-list="">
        {settings && (
          <PluginList
            engine={engine}
            listing={settings}
            disabled={!!busy}
            reload={async () => {
              await run("Loading plugins…", async () => void (await load()));
            }}
          />
        )}
      </div>
      {!data && error && (
        <Button
          variant="neutral"
          size="sm"
          type="button"
          onClick={() => void run("Loading plugins…", async () => void (await load()))}
        >
          Reload
        </Button>
      )}
      <div hidden={!manage || !data?.canInstall} data-package-manager="">
        {data && (
          <>
            {data.moved.length > 0 && <SettingsSection>Needs its own package</SettingsSection>}
            {agents.length > 0 && (
              <SettingsRow label={agentNames} hint={agentsHint(agents, data.canInstall)}>
                {data.canInstall && !agents.every(isPicking) && (
                  <Button
                    size="sm"
                    type="button"
                    disabled={!!busy}
                    aria-label={`Install ${agentNames}`}
                    onClick={() => ask(...agents)}
                  >
                    {agents.length === 1 ? "Install" : "Install all"}
                  </Button>
                )}
              </SettingsRow>
            )}
            {agents.some(isPicking) && pickRows}
            {data.moved.map((plugin) => {
              const { version: offered } = plugin;
              if (plugin.kind === "agent-provider" && offered !== null) return null;
              return (
                <SettingsRow
                  key={plugin.package}
                  label={plugin.label}
                  hint={movedHint(plugin, data.canInstall)}
                >
                  {data.canInstall && offered !== null && (
                    <Button
                      size="sm"
                      type="button"
                      disabled={!!busy}
                      aria-label={`Install ${plugin.label}`}
                      onClick={() => void install({ ...plugin, version: offered })}
                    >
                      Install
                    </Button>
                  )}
                </SettingsRow>
              );
            })}
            {data.canInstall && installed.length > 0 && (
              <SettingsFold
                label="Update or remove"
                value={`${installed.length} ${installed.length === 1 ? "plugin" : "plugins"}`}
              >
                {installed.map((plugin) => (
                  <SettingsRow key={plugin.package} label={plugin.label} hint={detail(plugin)}>
                    <div className="settings-panel-actions">
                      {removing !== plugin.package && (
                        <>
                          <Button
                            variant="neutral"
                            size="sm"
                            type="button"
                            disabled={!!busy}
                            aria-label={`Update ${plugin.label}`}
                            onClick={() => {
                              if (plugin.rebuildable) {
                                void install({ ...plugin, source: "clone" });
                                return;
                              }
                              setPreview(undefined);
                              setName(plugin.package);
                              setVersion("");
                              versionField.current?.focus();
                            }}
                          >
                            Update
                          </Button>
                          <Button
                            variant="neutral"
                            size="sm"
                            type="button"
                            disabled={!!busy}
                            aria-label={`Remove ${plugin.label}`}
                            onClick={() => {
                              setDeleteData(false);
                              setRemoving(plugin.package);
                            }}
                          >
                            Remove
                          </Button>
                        </>
                      )}
                      {removing === plugin.package && (
                        <>
                          <DeleteDataChoice
                            rows={plugin.rows}
                            checked={deleteData}
                            disabled={!!busy}
                            choose={setDeleteData}
                          />
                          <Button
                            size="sm"
                            type="button"
                            disabled={!!busy}
                            onClick={() => void remove(plugin)}
                          >
                            Remove {plugin.label}
                          </Button>
                          <Button
                            variant="neutral"
                            size="sm"
                            type="button"
                            onClick={() => setRemoving("")}
                          >
                            Cancel
                          </Button>
                        </>
                      )}
                    </div>
                  </SettingsRow>
                ))}
              </SettingsFold>
            )}
            {data.available.length > 0 && <SettingsSection>Available</SettingsSection>}
            {data.available.map((plugin) => (
              <Fragment key={plugin.package}>
                <SettingsRow
                  label={plugin.label}
                  hint={[
                    `${pluginKindLabel(plugin.kind)} · ${plugin.package} · ${offer(plugin)}`,
                    plugin.detection,
                  ]
                    .filter(Boolean)
                    .join(" ")}
                >
                  {data.canInstall && plugin.version !== null && !isPicking(plugin) && (
                    <Button
                      variant="neutral"
                      size="sm"
                      type="button"
                      disabled={!!busy}
                      aria-label={`Install ${plugin.label}`}
                      onClick={() => ask({ ...plugin, version: plugin.version! })}
                    >
                      Install
                    </Button>
                  )}
                </SettingsRow>
                {isPicking(plugin) && pickRows}
              </Fragment>
            ))}
            {data.canInstall && (
              <>
                <SettingsSection>Install a plugin</SettingsSection>
                <form
                  onSubmit={(event) => {
                    event.preventDefault();
                    void look();
                  }}
                >
                  <SettingsRow
                    label="Package name"
                    hint="The plugin's name on npm."
                    controlId="plugin-package-name"
                  >
                    <input
                      id="plugin-package-name"
                      type="text"
                      required
                      maxLength={214}
                      autoComplete="off"
                      spellCheck={false}
                      placeholder="@acme/paws-tracker"
                      value={name}
                      disabled={!!busy}
                      onChange={(event) => {
                        setPreview(undefined);
                        setName(event.target.value);
                      }}
                    />
                  </SettingsRow>
                  <SettingsRow
                    label="Exact version"
                    hint="Paws never updates a plugin by itself."
                    controlId="plugin-package-version"
                  >
                    <input
                      id="plugin-package-version"
                      ref={versionField}
                      type="text"
                      required
                      maxLength={64}
                      autoComplete="off"
                      spellCheck={false}
                      placeholder="1.2.0"
                      value={version}
                      disabled={!!busy}
                      onChange={(event) => {
                        setPreview(undefined);
                        setVersion(event.target.value);
                      }}
                    />
                    {!preview && (
                      <div className="settings-panel-actions">
                        <Button type="submit" variant="neutral" size="sm" disabled={!!busy}>
                          Check package
                        </Button>
                      </div>
                    )}
                  </SettingsRow>
                </form>
                <SettingsRow
                  label="Or a file"
                  hint="For a plugin that you are building. Make the file with paws plugin pack."
                  controlId="plugin-package-file"
                >
                  <input
                    id="plugin-package-file"
                    type="file"
                    accept=".tgz"
                    disabled={!!busy}
                    onChange={(event) => {
                      const chosen = event.target.files?.[0];
                      // Why: Choosing the same file again after a new build has to count as a change.
                      event.target.value = "";
                      if (chosen) void lookAt(chosen);
                    }}
                  />
                </SettingsRow>
                {preview && (
                  <section aria-label={`Install ${preview.label}`} data-plugin-preview="">
                    <SettingsRow
                      label={preview.label}
                      hint={`${pluginKindLabel(preview.kind)} · ${preview.package}`}
                    >
                      <p>
                        {current && current.version !== preview.version
                          ? `Version ${current.version} → ${preview.version}`
                          : `Version ${preview.version}`}
                      </p>
                      {preview.file && (
                        <p>
                          From a file. Paws can't check who made it, even if it has the name of one
                          of Paws' own plugins.
                          {current?.version === preview.version &&
                            " It replaces the installed build of the same version."}
                        </p>
                      )}
                      <p>
                        {preview.needs.length === 0
                          ? "It asks for nothing extra."
                          : `It needs: ${preview.needs.join(", ")}.`}
                      </p>
                      {preview.parts &&
                        abilities(preview.parts).map((line) => <p key={line}>{line}</p>)}
                      {preview.words &&
                        vmSayings(preview.words).map((line) => <p key={line}>{line}</p>)}
                      {current && added.length > 0 && (
                        <p>New in this version: {added.join(", ")}.</p>
                      )}
                      {converts(current, preview) && <p>{converts(current, preview)}</p>}
                      <p>
                        This plugin runs inside Paws and can do anything Paws can. Only install
                        plugins you trust.
                      </p>
                      {pickers([preview])}
                      <div className="settings-panel-actions">
                        <Button
                          size="sm"
                          type="button"
                          disabled={!!busy || !ready(preview)}
                          onClick={() => void installPicked(preview)}
                        >
                          {current ? "Update plugin" : "Install plugin"}
                        </Button>
                        <Button
                          variant="neutral"
                          size="sm"
                          type="button"
                          disabled={!!busy}
                          onClick={() => setPreview(undefined)}
                        >
                          Cancel
                        </Button>
                      </div>
                    </SettingsRow>
                  </section>
                )}
              </>
            )}
            {!data.needsRestart && restart}
          </>
        )}
      </div>
    </div>
  );
}

export function mountPluginPackages(
  root: HTMLElement,
  engine: string,
  open: (path: string) => void,
  summary?: Summary,
) {
  renderMarkup(
    root,
    <PluginPackages
      actions={root.closest(".workspace-detail")?.querySelector("#settings-head-actions") ?? null}
      aside={root.closest(".ws-layout")?.querySelector("[data-ws-summary]") ?? null}
      engine={engine}
      open={open}
      summary={summary}
      key={workspaceReader()}
    />,
    {
      preserveEdits: false,
    },
  );
}
