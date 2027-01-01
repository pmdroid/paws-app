import { useEffect, useState } from "react";
import { journalCaught } from "../journal";
import {
  openPluginsWithNote,
  pluginPackagesRequest,
  pluginSettingsRequest,
} from "./plugin-requests";
import type { PluginSummary } from "./plugin-state";
import { routeHref } from "./route";
import { settingsDate } from "./settings-time";
import { Button } from "./ui/button";
import { SettingsRow, SettingsSection } from "./ui/design";
import type { AuditEntry } from "./workspace-audit";

/* Why: The page is about one plugin already, so its entries leave the plugin's ID out. */
function logText({ action, subject }: AuditEntry, id: string): string {
  if (action === "plugin.installed") return `Installed ${subject}`;
  if (action === "plugin.removed") return "Removed";
  if (action === "plugin.turned_on") return "Turned on again";
  if (action === "agent.default_provider") return `Default provider ${subject}`;
  return [` of ${id}`, ` for ${id}`, ` ${id}`]
    .reduce((text, name) => text.replace(name, ""), subject)
    .replace(/^(?:Saved|Removed) credential (.+)$/, (line, slot) =>
      line.replace(` ${slot}`, ` "${slot}"`),
    );
}

export function PluginLog({
  engine,
  id,
  revision,
}: {
  engine: string;
  id: string;
  revision: unknown;
}) {
  const [log, setLog] = useState<AuditEntry[] | null>();
  useEffect(() => {
    let active = true;
    pluginSettingsRequest(engine, "GET", undefined, `?log=${encodeURIComponent(id)}`)
      .then((answer) => active && setLog(answer.log ?? []))
      .catch((error) => {
        journalCaught(error, "plugin-log.load", null);
        if (active) setLog(null);
      });
    return () => {
      active = false;
    };
  }, [engine, id, revision]);
  return (
    <section aria-label="Log" data-plugin-log="">
      <SettingsSection>Log</SettingsSection>
      {log === undefined && (
        <p className="settings-empty" role="status">
          Loading the log…
        </p>
      )}
      {log === null && <p role="alert">Paws can’t read the log. Reload the page to try again.</p>}
      {log?.length === 0 && <p className="settings-empty">Nothing recorded yet.</p>}
      {log?.map((entry) => (
        <SettingsRow
          key={entry.id}
          label={logText(entry, id)}
          hint={`${entry.actorName ?? entry.actorId ?? "Paws"} · ${settingsDate(new Date(entry.createdAt))}`}
        >
          {null}
        </SettingsRow>
      ))}
      <p className="ds-hint">
        Every workspace change is in{" "}
        <a href={routeHref({ view: "workspace", page: "audit" })}>Audit history</a>.
      </p>
    </section>
  );
}

const rowCount = (rows: number) => `${rows.toLocaleString()} ${rows === 1 ? "row" : "rows"}`;

export function DeleteDataChoice({
  rows,
  checked,
  disabled,
  choose,
}: {
  rows: number | undefined;
  checked: boolean;
  disabled: boolean;
  choose(checked: boolean): void;
}) {
  if (!rows) return null;
  return (
    <label>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => choose(event.target.checked)}
      />{" "}
      Also delete its data ({rowCount(rows)})
    </label>
  );
}

export function PluginRemoval({
  engine,
  plugin,
  open,
}: {
  engine: string;
  plugin: PluginSummary;
  open: (path: string) => void;
}) {
  const [allowed, setAllowed] = useState(false);
  const [rows, setRows] = useState<number>();
  const [deleteData, setDeleteData] = useState(false);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { package: name, label } = plugin;
  useEffect(() => {
    let active = true;
    pluginPackagesRequest(engine, "GET")
      .then((listing) => {
        if (!active) return;
        setAllowed(listing.canInstall === true);
        setRows(
          (listing.plugins as { package: string; rows?: number }[] | undefined)?.find(
            (entry) => entry.package === name,
          )?.rows,
        );
      })
      .catch((caught) => journalCaught(caught, "plugin-log.packages", null));
    return () => {
      active = false;
    };
  }, [engine, name]);
  if (!allowed) return null;
  const remove = async () => {
    setBusy(true);
    setError("");
    try {
      const { stops } = await pluginPackagesRequest(engine, "DELETE", {
        package: name,
        ...(deleteData ? { deleteData } : {}),
      });
      openPluginsWithNote(open, removedNote(label, stops));
    } catch (caught) {
      journalCaught(caught, "plugin-log.remove", null);
      setError(caught instanceof Error ? caught.message : "Try again.");
      setBusy(false);
    }
  };
  return (
    <section aria-label="Remove" className="plugin-removal">
      <SettingsSection>Remove</SettingsSection>
      <SettingsRow
        label={`Remove ${label}`}
        hint="Its saved settings are kept. To update it, use the Plugins page."
      >
        <div className="settings-panel-actions">
          {asking && (
            <DeleteDataChoice
              {...{ rows, checked: deleteData, disabled: busy, choose: setDeleteData }}
            />
          )}
          <Button
            variant={asking ? undefined : "neutral"}
            size="sm"
            type="button"
            disabled={busy}
            onClick={() => (asking ? void remove() : setAsking(true))}
          >
            {asking ? `Remove ${label}` : "Remove"}
          </Button>
          {asking && (
            <Button
              variant="neutral"
              size="sm"
              type="button"
              disabled={busy}
              onClick={() => {
                setAsking(false);
                setDeleteData(false);
              }}
            >
              Cancel
            </Button>
          )}
        </div>
        {error && <p role="alert">{error}</p>}
      </SettingsRow>
    </section>
  );
}

export function removedNote(label: string, stops: "now" | "after_work" | "at_restart"): string {
  if (stops === "at_restart") return `${label} is removed. It keeps running until Paws restarts.`;
  if (stops === "after_work")
    return `${label} is removed. It stops once the work that uses it has finished.`;
  return `${label} is removed.`;
}
