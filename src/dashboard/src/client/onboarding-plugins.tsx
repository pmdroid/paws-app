import { useEffect, useState } from "react";
import { journalCaught } from "../journal";
import { usualChoice } from "./agent-provider";
import type { PluginListing } from "./plugin-packages";
import type { PluginSettingsListing } from "./plugin-list";
import { pluginPackagesRequest, pluginSettingsRequest } from "./plugin-requests";
import { RestartPaws } from "./restart-paws";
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
  const [error, fail] = useState("");
  const [busy, wait] = useState(false);
  const [picked, pick] = useState<Record<string, string>>({});
  const load = async () => {
    const [packages, settings] = await Promise.all([
      pluginPackagesRequest("", "GET"),
      pluginSettingsRequest("", "GET"),
    ]);
    set({ packages: packages as PluginListing, settings: settings as PluginSettingsListing });
  };
  const run = async (offer?: Offer, provider?: string) => {
    wait(true);
    fail("");
    try {
      if (offer)
        await pluginPackagesRequest("", "POST", {
          package: offer.package,
          ...(offer.source === "clone" ? { source: "clone" } : { version: offer.version }),
          ...(provider ? { provider } : {}),
        });
      await load();
    } catch (caught) {
      journalCaught(caught, "onboarding.plugins", null);
      fail(caught instanceof Error ? caught.message : "Cannot load plugins.");
    } finally {
      wait(false);
    }
  };
  useEffect(() => {
    void run();
  }, []);
  const rows = catalog
    ? plugins(catalog).filter(({ id }) => (only ? id === only : id.startsWith(kind + ":")))
    : [];
  return (
    <>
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
      {rows.map(({ id, label, state, editable, offer }) => {
        const provider = picked[id] ?? usualChoice(offer?.providers);
        return (
          <div className="guide-package" key={id}>
            <div className="guide-row">
              <div>
                <strong>{label}</strong>
                <small>{state}</small>
              </div>
              {offer?.providers?.length && catalog?.packages.canInstall ? (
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
              {editable && kind !== "agent-provider" && (
                <Button variant="outline" disabled={busy} onClick={() => configure(id, label)}>
                  Configure
                </Button>
              )}
              {offer?.source && catalog?.packages.canInstall && (
                <Button
                  variant="outline"
                  disabled={busy || (!!offer.providers?.length && !provider)}
                  onClick={() => void run(offer, provider)}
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
