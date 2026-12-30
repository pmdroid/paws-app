import { RunnerSetup } from "./onboarding-runner";
import { MOVED_PLUGINS } from "../../../plugins/shipped";
import { useEffect, useState } from "react";
import { journalCaught } from "../journal";
import { usualChoice, type DefaultProvider } from "./agent-provider";
import type { PluginListing } from "./plugin-packages";
import type { PluginSettingsListing } from "./plugin-list";
import { pluginPackagesRequest, pluginSettingsRequest } from "./plugin-requests";
import { RestartPaws } from "./restart-paws";
import { AGENTS_API_PATH, type InstalledAgentsResponse } from "../agents";
import { Button } from "./ui/button";

type Offer = PluginListing["available"][number];
type Catalog = {
  packages: PluginListing;
  settings: Omit<PluginSettingsListing, "entries"> & {
    entries: (PluginSettingsListing["entries"][number] & { defaultProvider?: DefaultProvider })[];
  };
};
type Plugin = {
  id: string;
  label: string;
  state: string;
  editable: boolean;
  offer?: Offer;
  provider?: string;
};

const agentArt = {
  burst: "M12 2v20M2 12h20M5 5l14 14M19 5 5 19M8 3l8 18M3 16l18-8M21 16 3 8M16 3 8 21",
  frame: "M3 3h18v18H3zM9 8h6v8H9z",
  code: "M8 6l-6 6 6 6m8-12 6 6-6 6M14 3l-4 18",
};

function AgentMark({ id }: { id?: string }) {
  const icon = MOVED_PLUGINS.find((p) => p.kind + ":" + p.id === id)?.setupIcon;
  const size = id ? 19 : 17;
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.85"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {id ? (
        <path d={agentArt[icon ?? "code"]} />
      ) : (
        <>
          <circle cx="12" cy="12" r="9" />
          <path d="m8 12 3 3 5-6" />
        </>
      )}
    </svg>
  );
}

function plugins({ packages, settings }: Catalog) {
  const rows = new Map<string, Plugin>();
  for (const offer of [...packages.available, ...packages.moved]) {
    const id = offer.kind + ":" + offer.id;
    rows.set(id, {
      id,
      label: offer.label,
      state: offer.source ? "Available" : "Install from file in Plugins",
      editable: false,
      offer,
    });
  }
  for (const item of packages.plugins.toSorted((a, b) => a.installedAt - b.installedAt)) {
    const id = item.kind + ":" + item.id;
    rows.set(id, {
      id,
      label: item.label,
      state:
        item.state === "waiting_for_restart"
          ? "Restart required"
          : item.state === "running"
            ? "Installed"
            : (item.problem ?? item.state),
      editable: false,
    });
  }
  for (const item of settings.entries) {
    const row = rows.get(item.id);
    const disabled = settings.switches?.entries.find((x) => x.id === item.id)?.enabled === false;
    const current = item.defaultProvider;
    rows.set(item.id, {
      id: item.id,
      label: item.label,
      provider: current?.choices.find((p) => p.id === current.current)?.label,
      state:
        disabled || item.state === "off"
          ? "Off"
          : item.state === "waiting_for_restart"
            ? "Restart required"
            : item.state === "failed"
              ? "Failed to start"
              : row?.state === "Restart required"
                ? row.state
                : "Installed",
      editable: true,
    });
  }
  return [...rows.values()];
}

export function PluginChoices({
  kind,
  only,
  editor,
  introduction,
  configure,
}: {
  kind: string;
  only?: string;
  introduction?: string;
  editor?: React.ReactNode;
  configure: (id: string, label: string) => void;
}) {
  const [catalog, set] = useState<Catalog>();
  const [runner, selectRunner] = useState("");
  const agents = kind === "agent-provider";
  const machines = kind === "vm-provider";
  const [error, fail] = useState("");
  const [busy, wait] = useState(false);
  const [picked, pick] = useState<Record<string, string>>({});
  const load = async () => {
    const [packages, settings] = await Promise.all([
      pluginPackagesRequest("", "GET"),
      pluginSettingsRequest("", "GET"),
    ]);
    const listing = settings as Catalog["settings"];
    if (agents) {
      const response = await fetch(AGENTS_API_PATH, { cache: "no-store" });
      if (response.ok) {
        const active = (await response.json()) as InstalledAgentsResponse;
        for (const agent of active.agents) {
          const id = kind + ":" + agent.id;
          if (!listing.entries.some((entry) => entry.id === id))
            listing.entries.push({ id, label: agent.label, state: "running" });
        }
      }
    }
    set({ packages: packages as PluginListing, settings: listing });
  };
  const providerFor = (offer: Offer) => {
    const choice = picked[offer.kind + ":" + offer.id];
    return offer.providers?.some((p) => p.id === choice && (p.source || p.installed))
      ? choice
      : usualChoice(offer.providers);
  };
  const run = async (offers: Offer[] = []) => {
    wait(true);
    fail("");
    const problems: string[] = [];
    try {
      for (const offer of offers) {
        if (!offer.source) continue;
        const provider = providerFor(offer);
        try {
          if (offer.source === "npm") {
            const { preview } = (await pluginPackagesRequest("", "POST", {
              package: offer.package,
              version: offer.version,
              preview: true,
            })) as { preview: Offer };
            if (
              preview.id !== offer.id ||
              preview.kind !== offer.kind ||
              preview.version !== offer.version ||
              preview.package !== offer.package
            )
              throw new Error("Package changed. Refresh and try again.");
          }
          await pluginPackagesRequest("", "POST", {
            package: offer.package,
            ...(offer.source === "clone" ? { source: "clone" } : { version: offer.version }),
            ...(provider ? { provider } : {}),
          });
        } catch (caught) {
          journalCaught(caught, "onboarding.install", null);
          problems.push(
            offer.label +
              " · " +
              (caught instanceof Error ? caught.message : "Installation failed."),
          );
        }
      }
      await load();
    } catch (caught) {
      journalCaught(caught, "onboarding.plugins", null);
      problems.push(caught instanceof Error ? caught.message : "Cannot load plugins.");
    } finally {
      wait(false);
      fail(problems.join(" "));
    }
  };
  useEffect(() => {
    void run();
  }, []);
  const rows = catalog
    ? plugins(catalog).filter(({ id }) => (only ? id === only : id.startsWith(kind + ":")))
    : [];
  if (agents) rows.sort((a, b) => a.label.localeCompare(b.label));
  if (editor && only && rows.some(({ editable, state }) => editable && state === "Installed"))
    return editor;
  const offers = rows.flatMap(({ offer }) =>
    offer?.source && (!offer.providers?.length || providerFor(offer)) ? [offer] : [],
  );
  const enabled = catalog?.packages.canInstall && !catalog.packages.pluginsOff;
  const visible = rows.filter((row) => !machines || row.id === runner);
  return (
    <>
      {introduction && <p className="guide-intro">{introduction}</p>}
      {machines && (
        <div className="guide-runner-options">
          <RunnerSetup options={rows} onProvider={selectRunner} />
        </div>
      )}
      {catalog?.packages.pluginsOff && <p>Plugins are disabled by the server.</p>}
      {error && (
        <p role="alert">
          {error}{" "}
          <Button disabled={busy} onClick={() => void run()}>
            Retry
          </Button>
        </p>
      )}
      {busy && <p role="status">{catalog ? "Updating plugins…" : "Checking plugins…"}</p>}
      {catalog && !machines && !rows.length && (
        <p>No matching plugins available. You can add a package later in Workspace settings.</p>
      )}
      {visible.length > 0 && (
        <div className={agents ? "guide-agents" : undefined}>
          {agents && (
            <div className="guide-subhead">
              <h3>Coding agents</h3>
              {enabled && offers.length > 0 ? (
                <button className="guide-install" disabled={busy} onClick={() => void run(offers)}>
                  Install all
                </button>
              ) : (
                rows.every((row) => row.state === "Installed") && (
                  <span className="guide-success">
                    <AgentMark />
                    All installed
                  </span>
                )
              )}
            </div>
          )}
          {visible.map(({ id, label, state, editable, offer, provider: installedProvider }) => {
            const provider = offer && providerFor(offer);
            const providerLabel =
              installedProvider ?? offer?.providers?.find((p) => p.id === provider)?.label;
            const installed = state === "Installed";
            const canManage =
              editable &&
              (!agents ||
                catalog?.settings.entries.some((entry) => entry.id === id && entry.version));
            const select =
              offer?.providers?.length && enabled ? (
                <select
                  className={agents ? "guide-agent-choice" : "guide-provider"}
                  aria-label={"Provider for " + label}
                  title={"Choose provider for " + label}
                  disabled={busy}
                  value={provider ?? ""}
                  onChange={(e) => pick({ ...picked, [id]: e.currentTarget.value })}
                >
                  {!provider && <option value="">None available</option>}
                  {offer.providers.map((choice) => (
                    <option
                      key={choice.id}
                      value={choice.id}
                      disabled={!choice.installed && !choice.source}
                    >
                      {choice.label}
                      {choice.installed
                        ? ""
                        : choice.source
                          ? " · install together"
                          : " · unavailable"}
                    </option>
                  ))}
                </select>
              ) : null;
            const row = (
              <div key={id} className="guide-row">
                {agents && <AgentMark id={id} />}
                <div>
                  <strong>{label}</strong>
                  {agents && select ? (
                    <small className="guide-agent-picker">
                      {providerLabel ?? "None available"}
                      {select}
                    </small>
                  ) : agents && providerLabel ? (
                    <small>{providerLabel}</small>
                  ) : null}
                  {(!agents || (!installed && state !== "Available")) && <small>{state}</small>}
                </div>
                {!agents && select}
                {agents && installed && (
                  <span className="guide-success">
                    <AgentMark />
                    Installed
                  </span>
                )}
                {canManage &&
                  (agents ? (
                    <button
                      className="guide-manage"
                      disabled={busy}
                      onClick={() => configure(id, label)}
                    >
                      Manage
                    </button>
                  ) : (
                    <Button variant="outline" disabled={busy} onClick={() => configure(id, label)}>
                      Configure
                    </Button>
                  ))}
                {offer?.source && enabled && (
                  <Button
                    className={agents ? "guide-install" : undefined}
                    variant="outline"
                    disabled={busy || (!!offer.providers?.length && !provider)}
                    onClick={() => void run([offer])}
                  >
                    Install
                  </Button>
                )}
              </div>
            );
            return agents ? (
              row
            ) : (
              <div className="guide-package" key={id}>
                {row}
              </div>
            );
          })}
        </div>
      )}
      {catalog && !catalog.packages.canInstall && rows.some((row) => row.offer) && (
        <p>Package installation is disabled here.</p>
      )}
      {catalog?.packages.needsRestart && rows.some((row) => row.state === "Restart required") && (
        <RestartPaws
          engine={window.location.origin}
          needed
          hint="Restart Paws to activate installed plugins."
        />
      )}
    </>
  );
}
