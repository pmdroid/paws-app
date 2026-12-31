import { useEffect, useState } from "react";
import type { DefaultProvider } from "./agent-provider";
import { ago } from "./format";
import { journalCaught } from "../journal";
import { pluginSettingsRequest } from "./plugin-requests";
import { SettingsChoice, StatusGlyph } from "./ui/design";

export type PluginSummary = {
  id: string;
  label: string;
  version?: string;
  package?: string;
  state?: "running" | "waiting_for_restart" | "failed" | "turned_off" | "off";
  reason?: string;
  runningVersion?: string | null;
  defaultProvider?: DefaultProvider;
  worksWith?: readonly object[];
  /* Why: An extension with a check stands with the checks. */
  check?: boolean;
};
export type WorkspaceSwitches = {
  revision: number;
  entries: {
    id: string;
    label: string;
    enabled: boolean;
    changes?: { allowed: boolean; tools: string[] };
  }[];
};
type PluginHealth = {
  state: "working" | "attention" | "failing";
  checkedAt: number | null;
  text?: string;
  fix?: string;
};
export type PluginHealthList = Record<string, PluginHealth>;

const states = {
  running: ["completed", "Running"],
  waiting_for_restart: ["queued", "Starts after a restart"],
  failed: ["needs_human", "Failed to start"],
  turned_off: ["needs_human", "Turned off by Paws"],
  off: ["stopped", "Off"],
} as const;
const healths = {
  working: ["completed", "Working"],
  attention: ["needs_human", "Needs attention"],
  failing: ["needs_human", "Not working"],
} as const;

const events: Readonly<Record<string, string>> = {
  "branch.checked": "Checks on the default branch",
  "review.completed": "An accepted review",
};
export const eventLabel = (event: string) => events[event] ?? event;

/* Why: One plugin is off for every workspace, for this one, or not at all. Only the last one does any work here. */
export function pluginState(plugin: PluginSummary, switches: WorkspaceSwitches | undefined) {
  const state = plugin.state ?? "running";
  const { runningVersion } = plugin;
  const enabled = switches?.entries.find(({ id }) => id === plugin.id)?.enabled !== false;
  const [glyph, label] = states[state === "running" && !enabled ? "off" : state];
  const kept = (until: string) =>
    runningVersion ? ` Version ${runningVersion} is running ${until}.` : "";
  const reason =
    state === "failed" || state === "turned_off"
      ? ((plugin.reason ?? "") + kept("instead")).trim()
      : state === "waiting_for_restart"
        ? kept("until then").trim()
        : state === "off"
          ? "Paws was started with PAWS_PLUGINS=off."
          : enabled
            ? ""
            : "Off for this workspace.";
  return { glyph, label, reason, works: enabled && (state === "running" || !!runningVersion) };
}

/* Why: The checks can take a while, so the list and the page show before them. */
export function usePluginHealth(engine: string, revision: unknown) {
  const [health, setHealth] = useState<PluginHealthList | null>();
  useEffect(() => {
    if (!revision) return;
    let active = true;
    pluginSettingsRequest(engine, "GET", undefined, "?health=1")
      .then((answer) => active && setHealth(answer.health ?? {}))
      .catch((error) => {
        journalCaught(error, "plugin-state.health", null);
        if (active) setHealth(null);
      });
    return () => {
      active = false;
    };
  }, [engine, revision]);
  return health;
}

export function PluginHealthState({
  id,
  works,
  health,
}: {
  id: string;
  works: boolean;
  health: PluginHealthList | null | undefined;
}) {
  if (!works) return <span className="ds-hint">Not checked</span>;
  if (health === undefined) return <span className="ds-hint">Checking…</span>;
  const own = health?.[id];
  if (!own) return <span className="ds-hint">Not checked yet</span>;
  const [glyph, label] = healths[own.state];
  return <StatusGlyph state={glyph} label={label} />;
}

const sentence = (text = "") => text.replace(/[^.!?]$/, "$&.");

export function healthDetail(id: string, health: PluginHealthList | null | undefined): string {
  const own = health?.[id];
  if (!own) return "";
  const checked = own.checkedAt
    ? `Checked ${ago(new Date(own.checkedAt).toISOString(), new Date().toISOString())}.`
    : "";
  return [sentence(own.text), own.fix, checked].filter(Boolean).join(" ");
}

export function WorkspaceSwitch({
  id,
  engine,
  switches,
  disabled,
  changes = false,
  onChange,
}: {
  id: string;
  engine: string;
  switches: WorkspaceSwitches | undefined;
  disabled?: boolean;
  /* Why: The same switch for what the plugin's tools may change. */
  changes?: boolean;
  onChange: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const entry = switches?.entries.find((row) => row.id === id);
  if (!entry || (changes && !entry.changes)) return null;
  const on = changes ? entry.changes!.allowed : entry.enabled;
  const toggle = async (next: boolean) => {
    setBusy(true);
    setError("");
    try {
      const { revision: expectedRevision } = switches!;
      await pluginSettingsRequest(engine, "PUT", {
        ...{ id, expectedRevision },
        ...(changes ? { changes: next } : { enabled: next }),
      });
    } catch (caught) {
      journalCaught(caught, "plugin-state.switch", null);
      setError(caught instanceof Error ? caught.message : "Try again.");
    }
    await onChange();
    setBusy(false);
  };
  return (
    <div>
      <SettingsChoice
        kind="toggle"
        label={on ? "On" : "Off"}
        aria-label={
          changes ? "Allow changes by " + entry.label : "Use " + entry.label + " in this workspace"
        }
        checked={on}
        disabled={busy || disabled}
        onChange={(event) => void toggle(event.currentTarget.checked)}
      />
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
