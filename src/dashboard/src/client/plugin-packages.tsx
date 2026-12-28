import { useEffect, useRef, useState } from "react";
import { journalCaught } from "../journal";
import { readCsrfToken } from "./csrf";
import { pluginSettingsRequest } from "./plugin-settings";
import { routeHref } from "./route";
import { renderMarkup } from "./theme";
import { Button } from "./ui/button";
import { RestartPaws } from "./restart-paws";
import { SettingsChoice, SettingsRow, SettingsSection, StatusGlyph } from "./ui/design";
import { workspaceReader } from "./workspace-identity";

type Manifest = {
  package: string;
  version: string;
  id: string;
  kind: string;
  label: string;
  needs: string[];
};
type Preview = Manifest & { file?: ArrayBuffer };
type Installed = Manifest & {
  source: "npm" | "file" | "clone";
  /* Why: Paws can build this plugin again from the source that it runs from. */
  rebuildable: boolean;
  installedAt: number;
  state: "running" | "waiting_for_restart" | "failed" | "off";
  problem: string | null;
};
type Moved = Omit<Manifest, "needs" | "version"> & {
  version: string | null;
  source: "npm" | "clone" | null;
};
export type PluginListing = {
  canInstall: boolean;
  needsRestart: boolean;
  pluginsOff: boolean;
  plugins: Installed[];
  moved: Moved[];
  available: Moved[];
};

const kinds: Record<string, string> = {
  "issue-provider": "Tracker",
  "agent-provider": "Coding agent",
  "agent-tool": "Agent tool",
  "event-source": "Event source",
  network: "Network",
  "secrets-provider": "Secrets provider",
  "inference-provider": "Inference provider",
  "vm-provider": "Cloud VMs",
  "code-host": "Code host",
  "connected-app": "Connected app",
  exporter: "Export",
  stage: "Check",
};
/* Why: A Paws newer than this dashboard can list a kind it has no name for. "undefined" would show in its place. */
export const pluginKindLabel = (kind: string) =>
  Object.hasOwn(kinds, kind) ? kinds[kind]! : "Plugin";

type WorkspaceSwitches = {
  revision: number;
  entries: { id: string; label: string; enabled: boolean }[];
};

const states = {
  running: ["completed", "Running"],
  waiting_for_restart: ["queued", "Waiting for restart"],
  failed: ["needs_human", "Failed to start"],
  off: ["stopped", "Off"],
} as const;

/* Why: An update keeps the version before it until the new one has started, so one package can have two rows. */
function byPackage(plugins: readonly Installed[]): Installed[][] {
  const groups = new Map<string, Installed[]>();
  for (const plugin of plugins.toSorted((a, b) => b.installedAt - a.installedAt))
    groups.set(plugin.package, [...(groups.get(plugin.package) ?? []), plugin]);
  return [...groups.values()].toSorted((a, b) => a[0]!.label.localeCompare(b[0]!.label));
}

function detail([newest, ...older]: Installed[]): string {
  const running = older.find((entry) => entry.state === "running");
  const parts = [pluginKindLabel(newest!.kind), newest!.package, `version ${newest!.version}`];
  if (newest!.source === "file") parts.push("installed from a file");
  if (newest!.source === "clone") parts.push("built from this Paws’ source");
  const kept = running ? ` Version ${running.version} is running until then.` : "";
  if (newest!.state === "waiting_for_restart")
    return `${parts.join(" · ")}. Restart Paws to start it.${kept}`;
  if (newest!.state === "failed")
    return `${parts.join(" · ")}. ${newest!.problem ?? "Ask a workspace admin for the reason."}${
      running ? ` Version ${running.version} is running instead.` : ""
    }`;
  if (newest!.state === "off")
    return `${parts.join(" · ")}. Paws was started with PAWS_PLUGINS=off.`;
  return `${parts.join(" · ")}.`;
}

function movedHint(plugin: PluginListing["moved"][number], canInstall: boolean): string {
  const state = "This plugin no longer ships with Paws, so its work waits.";
  if (!canInstall) return `${state} An admin has to install its package.`;
  if (plugin.version === null)
    return `${state} Install ${plugin.package} from a file, then restart Paws.`;
  return `${state} Install ${plugin.package} ${plugin.version}${plugin.source === "clone" ? ", built from this Paws’ source," : ""} to keep using it.`;
}

type Offered = Moved & { version: string };
type Wanted = Pick<Manifest, "package" | "version" | "label"> &
  Pick<Preview, "file"> & { source?: Moved["source"] };

function offer({ version, source }: Moved): string {
  if (version === null) return "install it from a file";
  return `version ${version}${source === "clone" ? " · built from this Paws’ source" : ""}`;
}

const names = (plugins: readonly Moved[]) => plugins.map(({ label }) => label).join(", ");

function agentsHint(agents: readonly Offered[], canInstall: boolean): string {
  const packages = agents.length === 1 ? "its package" : "their packages";
  const state = `Work for ${names(agents)} waits until ${agents.length === 1 ? "its package is" : "their packages are"} installed.`;
  if (!canInstall) return `${state} An admin has to install ${packages}.`;
  return `${state} Install ${packages}, then restart Paws once. Accounts, models and prices stay as they are.`;
}

function PluginPackages({ engine }: { engine: string }) {
  const [data, setData] = useState<PluginListing>();
  const [pagesFailed, setPagesFailed] = useState(false);
  const [switches, setSwitches] = useState<WorkspaceSwitches>();
  const [switchAdmin, setSwitchAdmin] = useState(false);
  const [switchError, setSwitchError] = useState<{ id: string; message: string }>();
  const [pages, setPages] = useState<{ id: string; label: string }[]>([]);
  const [name, setName] = useState("");
  const [version, setVersion] = useState("");
  const [preview, setPreview] = useState<Preview>();
  const [removing, setRemoving] = useState("");
  const [busy, setBusy] = useState("");
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const pending = useRef(false);
  const versionField = useRef<HTMLInputElement>(null);

  const request = async (method: string, body?: unknown, query = "") => {
    const file = body instanceof ArrayBuffer;
    const response = await fetch(new URL(`/api/settings/plugin-packages${query}`, engine), {
      method,
      cache: "no-store",
      headers: {
        "content-type": file ? "application/gzip" : "application/json",
        "x-paws-csrf": readCsrfToken(document),
      },
      body: file ? body : body ? JSON.stringify(body) : undefined,
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Paws could not load the plugins.");
    return result;
  };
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
  const load = async () => {
    const [listing, settings] = await Promise.all([
      request("GET"),
      // Why: The list and its install form still work when the settings can't be read.
      pluginSettingsRequest(engine, "GET").catch((caught) => {
        journalCaught(caught, "plugin-packages.settings", null);
        return null;
      }),
    ]);
    setPages(settings?.entries ?? []);
    setSwitches(settings?.switches);
    setSwitchAdmin(settings?.admin === true);
    setPagesFailed(settings === null);
    setData(listing);
  };
  useEffect(() => {
    void run("Loading plugins…", load);
  }, [engine]);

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
            plugin.file ??
              (plugin.source === "clone"
                ? { package: plugin.package, source: "clone" }
                : { package: plugin.package, version: plugin.version }),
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
        setName("");
        setVersion("");
      }
      await load();
      if (unchanged.length > 0) setNote(`${unchanged.join(", ")} is up to date.`);
      if (done.length === 0) return;
      const installed = done.join(", ");
      const [are, them] = done.length === 1 ? ["is", "it"] : ["are", "them"];
      setNote(
        `${installed} ${are} installed. Restart Paws to start ${them}. You can install more before you restart.`,
      );
    });
  const remove = (plugin: Installed) =>
    run("Removing…", async () => {
      setRemoving("");
      await request("DELETE", { package: plugin.package });
      await load();
      setNote(
        plugin.state === "running"
          ? `${plugin.label} is removed. It keeps running until Paws restarts.`
          : `${plugin.label} is removed.`,
      );
    });

  const agents = (data?.moved ?? []).filter(
    (plugin): plugin is Offered => plugin.kind === "agent-provider" && plugin.version !== null,
  );
  const agentNames = names(agents);
  const groups = byPackage(data?.plugins ?? []);
  const settingsLink = (id: string, label: string) =>
    pages.some((page) => page.id === id) && (
      <a
        className="btn compact"
        href={routeHref({ view: "workspace", page: "plugins", plugin: id })}
        aria-label={`Settings of ${label}`}
      >
        Settings
      </a>
    );
  const toggle = (id: string, enabled: boolean) =>
    run("Saving workspace settings…", async () => {
      if (!switches) return;
      setSwitchError(undefined);
      try {
        await pluginSettingsRequest(engine, "PUT", {
          id,
          enabled,
          expectedRevision: switches.revision,
        });
        await load();
      } catch (caught) {
        journalCaught(caught, "plugin-packages.switch", null);
        setSwitchError({ id, message: caught instanceof Error ? caught.message : "Try again." });
        await load();
      }
    });
  const workspaceSwitch = (id: string) => {
    const entry = switches?.entries.find((row) => row.id === id);
    if (!entry)
      return (
        id.startsWith("vm-provider:") && (
          <a className="btn compact" href={routeHref({ view: "workspace", page: "runner-vms" })}>
            Runner VMs
          </a>
        )
      );
    return (
      <div>
        {switchAdmin ? (
          <SettingsChoice
            kind="toggle"
            label={entry.enabled ? "On" : "Off"}
            aria-label={"Use " + entry.label + " in this workspace"}
            checked={entry.enabled}
            disabled={!!busy}
            onChange={(event) => void toggle(id, event.currentTarget.checked)}
          />
        ) : (
          <span className="settings-tag">
            {entry.enabled ? "On for this workspace" : "Off for this workspace"}
          </span>
        )}
        {switchError?.id === id && <p role="alert">{switchError.message}</p>}
      </div>
    );
  };
  const rows = new Set((data?.plugins ?? []).map(({ kind, id }) => `${kind}:${id}`));
  const others = [
    ...new Map([...pages, ...(switches?.entries ?? [])].map((entry) => [entry.id, entry])).values(),
  ].filter(({ id }) => !rows.has(id));
  const current = preview && groups.find(([entry]) => entry!.package === preview.package)?.[0];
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
  const added = preview?.needs.filter((need) => !current?.needs.includes(need)) ?? [];
  return (
    <div data-design-primitive="">
      {error && <p role="alert">{error}</p>}
      {pagesFailed && (
        <p role="alert">
          Paws can’t read the plugins’ settings, so their links are missing. Reload to try again.
        </p>
      )}
      {(busy || note) && <p role="status">{busy || note}</p>}
      {!data && error && (
        <Button
          variant="neutral"
          size="sm"
          type="button"
          onClick={() => void run("Loading plugins…", load)}
        >
          Reload
        </Button>
      )}
      {data && (
        <>
          {data.needsRestart && restart}
          {data.moved.length > 0 && <SettingsSection>Needs its own package</SettingsSection>}
          {agents.length > 0 && (
            <SettingsRow label={agentNames} hint={agentsHint(agents, data.canInstall)}>
              {data.canInstall && (
                <Button
                  size="sm"
                  type="button"
                  disabled={!!busy}
                  aria-label={`Install ${agentNames}`}
                  onClick={() => void install(...agents)}
                >
                  {agents.length === 1 ? "Install" : "Install all"}
                </Button>
              )}
            </SettingsRow>
          )}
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
          <SettingsSection>Installed</SettingsSection>
          {groups.length === 0 && <p className="settings-empty">No plugins installed yet.</p>}
          {groups.map((versions) => {
            const plugin = versions[0]!;
            const [glyph, label] = states[plugin.state];
            return (
              <SettingsRow key={plugin.package} label={plugin.label} hint={detail(versions)}>
                <div className="settings-panel-actions">
                  <StatusGlyph state={glyph} label={label} />
                  {settingsLink(`${plugin.kind}:${plugin.id}`, plugin.label)}
                  {workspaceSwitch(`${plugin.kind}:${plugin.id}`)}
                  {data.canInstall && removing !== plugin.package && (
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
                        onClick={() => setRemoving(plugin.package)}
                      >
                        Remove
                      </Button>
                    </>
                  )}
                  {removing === plugin.package && (
                    <>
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
            );
          })}
          {data.available.length > 0 && <SettingsSection>Available</SettingsSection>}
          {data.available.map((plugin) => (
            <SettingsRow
              key={plugin.package}
              label={plugin.label}
              hint={`${pluginKindLabel(plugin.kind)} · ${plugin.package} · ${offer(plugin)}`}
            >
              {data.canInstall && plugin.version !== null && (
                <Button
                  variant="neutral"
                  size="sm"
                  type="button"
                  disabled={!!busy}
                  aria-label={`Install ${plugin.label}`}
                  onClick={() => void install({ ...plugin, version: plugin.version! })}
                >
                  Install
                </Button>
              )}
            </SettingsRow>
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
                        From a file. Paws can't check who made it, even if it has the name of one of
                        Paws' own plugins.
                        {current?.version === preview.version &&
                          " It replaces the installed build of the same version."}
                      </p>
                    )}
                    <p>
                      {preview.needs.length === 0
                        ? "It asks for nothing extra."
                        : `It needs: ${preview.needs.join(", ")}.`}
                    </p>
                    {current && added.length > 0 && <p>New in this version: {added.join(", ")}.</p>}
                    <p>
                      This plugin runs inside Paws and can do anything Paws can. Only install
                      plugins you trust.
                    </p>
                    <div className="settings-panel-actions">
                      <Button
                        size="sm"
                        type="button"
                        disabled={!!busy}
                        onClick={() => void install(preview)}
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
          {others.length > 0 && <SettingsSection>Other plugins</SettingsSection>}
          {others.map(({ id, label }) => (
            <SettingsRow key={id} label={label} hint={pluginKindLabel(id.split(":")[0]!)}>
              <div className="settings-panel-actions">
                {settingsLink(id, label)}
                {workspaceSwitch(id)}
              </div>
            </SettingsRow>
          ))}
          {!data.needsRestart && restart}
        </>
      )}
    </div>
  );
}

export function mountPluginPackages(root: HTMLElement, engine: string) {
  renderMarkup(root, <PluginPackages engine={engine} key={workspaceReader()} />, {
    preserveEdits: false,
  });
}
