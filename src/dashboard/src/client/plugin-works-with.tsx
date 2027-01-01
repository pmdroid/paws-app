import { useEffect, useState } from "react";
import type { Run } from "./plugin-settings";
import { usualChoice, type AgentProviderChoice } from "./agent-provider";
import type { Values } from "./plugin-fields";
import { pluginPackagesRequest, pluginSettingsRequest } from "./plugin-requests";
import type { WorkspaceSwitches } from "./plugin-state";
import { RestartPaws } from "./restart-paws";
import { pluginHref, routeHref } from "./route";
import { journalCaught } from "../journal";
import { Button } from "./ui/button";
import { SettingsRow, SettingsSection, StatusGlyph } from "./ui/design";

export type WorkLine = {
  key: string;
  with: string;
  label: string;
  for: string;
  optional: boolean;
  skipped: boolean;
  state:
    | "install"
    | "restart"
    | "turn_on"
    | "open"
    | "helpers"
    | "add"
    | "change"
    | "unfit"
    | "key"
    | "test"
    | "ready";
  text?: string;
  add?: { list: string; value: Values };
};
type Source = {
  id: string;
  kind: string;
  package: string;
  version: string | null;
  source: "npm" | "clone" | null;
  providers?: AgentProviderChoice[];
};
type Packages = { canInstall: boolean; moved: Source[]; available: Source[] };

const ADD = "#add=";
/* Security: The address only names the asking plugin and its line. The entry itself comes from the server. */
const addHref = (plugin: string, line: WorkLine) =>
  `${pluginHref(line.with)}${ADD}${encodeURIComponent(JSON.stringify([plugin, line.key]))}`;

/* Why: The other plugin's page takes the entry into its form once. What is saved and what was typed stays. */
export function takeAddedEntry(
  id: string,
  entries: readonly { id: string; label: string; workspace: Values; worksWith?: WorkLine[] }[],
): { changes?: Values; note: string } | null {
  const { hash, pathname, search } = window.location;
  if (!hash.startsWith(ADD)) return null;
  window.history.replaceState(window.history.state, "", pathname + search);
  let wanted: unknown;
  try {
    wanted = JSON.parse(decodeURIComponent(hash.slice(ADD.length)));
  } catch (error) {
    journalCaught(error, "plugin-works-with.address", null);
    return null;
  }
  const [asking, key] = Array.isArray(wanted) ? wanted : [];
  const from = entries.find((entry) => entry.id === asking);
  const line = from?.worksWith?.find((one) => one.key === key && one.with === id);
  const saved = entries.find((entry) => entry.id === id)?.workspace;
  if (!from || !line || !saved) return null;
  if (!line.add) return { note: line.text ?? `${line.label} is already here.` };
  const { list, value } = line.add;
  const before = Array.isArray(saved[list]) ? (saved[list] as unknown[]) : [];
  return {
    changes: { ...saved, [list]: [...before, value] } as Values,
    note: `Filled in “${String(value.id)}” for ${from.label}. Check it and save the settings. Then save its key.`,
  };
}

function InstallStep({
  engine,
  line,
  packages,
  busy,
  run,
  reload,
}: {
  engine: string;
  line: WorkLine;
  packages: Packages | null | undefined;
  busy: boolean;
  run: Run;
  reload: () => Promise<void>;
}) {
  if (packages === undefined) return <span className="ds-hint">Looking for its package…</span>;
  const found = [...(packages?.moved ?? []), ...(packages?.available ?? [])].find(
    ({ kind, id }) => `${kind}:${id}` === line.with,
  );
  const manage = (
    <a className="ws-link" href={`${routeHref({ view: "workspace", page: "plugins" })}#packages`}>
      Manage packages
    </a>
  );
  if (!found || found.version === null || !packages?.canInstall)
    return (
      <>
        <span className="ds-hint">
          {packages && !packages.canInstall
            ? "Not installed. No single workspace can install it here."
            : "Not installed. Paws knows no package for it, so install it from a file."}
        </span>
        {manage}
      </>
    );
  // Why: An agent asks which provider comes along, and the packages page asks that.
  if (found.providers?.length && !usualChoice(found.providers)) return manage;
  const provider = usualChoice(found.providers);
  return (
    <Button
      size="sm"
      type="button"
      disabled={busy}
      aria-label={`Install ${line.label}`}
      onClick={() =>
        void run(async () => {
          await pluginPackagesRequest(engine, "POST", {
            package: found.package,
            ...(found.source === "clone" ? { source: "clone" } : { version: found.version }),
            ...(provider ? { provider } : {}),
          });
          await reload();
        })
      }
    >
      Install
    </Button>
  );
}

/* Why: One next step per line. Nothing here installs, saves or turns on anything without a press. */
export function PluginWorksWith({
  engine,
  plugin,
  lines,
  switches,
  busy,
  run,
  reload,
}: {
  engine: string;
  plugin: string;
  lines: readonly WorkLine[];
  switches: WorkspaceSwitches | undefined;
  busy: boolean;
  run: Run;
  reload: () => Promise<void>;
}) {
  const [packages, setPackages] = useState<Packages | null>();
  const installs = lines.some(({ state, skipped }) => state === "install" && !skipped);
  useEffect(() => {
    if (!installs) return;
    let active = true;
    pluginPackagesRequest(engine, "GET")
      .then((answer: Packages) => active && setPackages(answer))
      .catch((error) => {
        journalCaught(error, "plugin-works-with.packages", null);
        if (active) setPackages(null);
      });
    return () => {
      active = false;
    };
  }, [engine, installs]);
  const send = (method: string, body: unknown) =>
    void run(async () => {
      await pluginSettingsRequest(engine, method, body);
      await reload();
    });
  const button = (label: string, line: WorkLine, press: () => void) => (
    <Button
      size="sm"
      type="button"
      disabled={busy}
      aria-label={`${label} ${line.label}`}
      onClick={press}
    >
      {label}
    </Button>
  );
  const open = (label: string, href: string) => (
    <a className="btn compact" href={href}>
      {label}
    </a>
  );
  const step = (line: WorkLine) => {
    if (line.state === "ready") return <StatusGlyph state="completed" label="Ready" />;
    if (line.state === "install")
      return <InstallStep {...{ engine, line, packages, busy, run, reload }} />;
    if (line.state === "turn_on")
      return button("Turn on", line, () =>
        send("PUT", {
          ...{ id: line.with, enabled: true },
          expectedRevision: switches?.revision ?? 0,
        }),
      );
    if (line.state === "test") return button("Test", line, () => send("POST", { id: line.with }));
    if (line.state === "helpers")
      return open("Set up helpers", routeHref({ view: "workspace", page: "helpers" }));
    if (line.state === "add") return open("Add", addHref(plugin, line));
    if (line.state === "restart")
      return <span className="ds-hint">Installed. Starts after a restart.</span>;
    return open(line.state === "key" ? "Add the key" : "Open", pluginHref(line.with));
  };
  const skip = (line: WorkLine) => (
    <Button
      variant="neutral"
      size="sm"
      type="button"
      disabled={busy}
      aria-label={line.skipped ? `Bring back ${line.label}` : `Skip ${line.label}`}
      onClick={() => send("PUT", { id: plugin, line: line.key, skipped: !line.skipped })}
    >
      {line.skipped ? "Bring back" : "Skip"}
    </Button>
  );
  return (
    <section aria-label="Works with" data-works-with="">
      <SettingsSection>Works with</SettingsSection>
      {lines.map((line) => (
        <SettingsRow
          key={line.key}
          label={line.label}
          hint={
            <>
              {line.optional ? "Optional." : "Needed."} {line.for}
              {line.text && !line.skipped && <> {line.text}</>}
            </>
          }
        >
          <div className="settings-panel-actions" data-work-line={line.key}>
            {line.skipped ? <span className="ds-hint">Skipped</span> : step(line)}
            {(line.skipped || line.state !== "ready") && skip(line)}
          </div>
        </SettingsRow>
      ))}
      {lines.some(({ state, skipped }) => state === "restart" && !skipped) && (
        <RestartPaws engine={engine} hint="Installed plugins start after a restart." />
      )}
    </section>
  );
}
