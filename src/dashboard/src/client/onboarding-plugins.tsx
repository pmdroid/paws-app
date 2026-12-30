import { useEffect, useState } from "react";
import { journalCaught } from "../journal";
import { usualChoice } from "./agent-provider";
import type { PluginListing } from "./plugin-packages";
import type { PluginSettingsListing } from "./plugin-list";
import { pluginPackagesRequest, pluginSettingsRequest } from "./plugin-requests";
import { RestartPaws } from "./restart-paws";
import { AGENTS_API_PATH, type InstalledAgentsResponse } from "../agents";
import { Button } from "./ui/button";

type Offer = PluginListing["available"][number];
type Catalog = { packages: PluginListing; settings: PluginSettingsListing };
type Plugin = { id: string; label: string; state: string; editable: boolean; offer?: Offer };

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
        item.state === "waiting_for_restart" ? "Restart required" : (item.problem ?? item.state),
      editable: false,
    });
  }
  for (const item of settings.entries) {
    const row = rows.get(item.id);
    const disabled = settings.switches?.entries.find((x) => x.id === item.id)?.enabled === false;
    rows.set(item.id, {
      id: item.id,
      label: item.label,
      state: disabled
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
  configure,
}: {
  kind: string;
  only?: string;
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
    const listing = settings as PluginSettingsListing;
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
  const providerFor = (offer: Offer) =>
    picked[offer.kind + ":" + offer.id] ?? usualChoice(offer.providers);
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
  const offers = rows.flatMap(({ offer }) =>
    offer?.source && (!offer.providers?.length || providerFor(offer)) ? [offer] : [],
  );
  const enabled = catalog?.packages.canInstall && !catalog.packages.pluginsOff;
  return (
    <>
      {agents && (
        <div className="guide-subhead">
          <h3>Coding agents</h3>
          {enabled && offers.length > 0 && (
            <Button
              variant="outline"
              size="compact"
              disabled={busy}
              onClick={() => void run(offers)}
            >
              Install all
            </Button>
          )}
        </div>
      )}
      {machines && (
        <>
          <label className="guide-runner">
            Runner provider
            <select value={runner} onChange={(e) => selectRunner(e.currentTarget.value)}>
              <option value="">Set up later</option>
              {rows.map((row) => (
                <option key={row.id} value={row.id}>
                  {row.label}
                </option>
              ))}
            </select>
          </label>
          {!runner && (
            <p className="guide-note">
              You can add a runner from Projects when you’re ready to run a task.
            </p>
          )}
        </>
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
      {busy && <p role="status">Checking plugins…</p>}
      {catalog && !rows.length && (
        <p>No matching plugins available. You can add a package later in Workspace settings.</p>
      )}
      {rows
        .filter((row) => !machines || row.id === runner)
        .map(({ id, label, state, editable, offer }) => {
          const provider = picked[id] ?? usualChoice(offer?.providers);
          return (
            <div className="guide-package" key={id}>
              <div className="guide-row">
                <div>
                  <strong>{label}</strong>
                  <small>{state}</small>
                </div>
                {offer?.providers?.length && enabled ? (
                  <select
                    className="guide-provider"
                    aria-label={"Provider for " + label}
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
                        {choice.installed ? "" : " · install together"}
                      </option>
                    ))}
                  </select>
                ) : null}
                {editable &&
                  (!agents ||
                    catalog?.settings.entries.some(
                      (entry) => entry.id === id && entry.version,
                    )) && (
                    <Button variant="outline" disabled={busy} onClick={() => configure(id, label)}>
                      {agents ? "Manage" : "Configure"}
                    </Button>
                  )}
                {offer?.source && enabled && (
                  <Button
                    variant="outline"
                    disabled={busy || (!!offer.providers?.length && !provider)}
                    onClick={() => void run([offer])}
                  >
                    Install
                  </Button>
                )}
              </div>
            </div>
          );
        })}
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
