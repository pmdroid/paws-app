import { useState } from "react";
import { Box, Bot, CodeXml, Link2, Server, Webhook, ShieldCheck, ChevronRight } from "lucide-react";
import { pluginHref } from "./route";
import { groupPlugins, pluginKindLabel } from "./plugin-groups";
import {
  healthDetail,
  PluginHealthState,
  pluginState,
  WorkspaceSwitch,
  usePluginHealth,
  type PluginSummary,
  type WorkspaceSwitches,
} from "./plugin-state";
import { SettingsRow, SettingsSection, StatusGlyph } from "./ui/design";

export type PluginSettingsListing = {
  entries: PluginSummary[];
  switches?: WorkspaceSwitches;
};

export function PluginList({
  engine,
  listing,
  disabled,
  reload,
}: {
  engine: string;
  listing: PluginSettingsListing;
  disabled: boolean;
  reload: () => Promise<void>;
}) {
  const [query, search] = useState("");
  const health = usePluginHealth(engine, listing);
  const { entries, switches } = listing;
  // Why: A tracker or agent that Paws got without a package can still be turned off here.
  const plugins = [
    ...new Map<string, PluginSummary>(
      [...(switches?.entries ?? []), ...entries].map((plugin) => [plugin.id, plugin]),
    ).values(),
  ];
  const named = new Map<string, number>();
  for (const { label } of plugins) named.set(label, (named.get(label) ?? 0) + 1);
  if (!plugins.length) return <p className="settings-empty">No plugins installed yet.</p>;
  const needle = query.trim().toLowerCase();
  const filtered = plugins.filter((plugin) =>
    [
      plugin.label,
      plugin.id,
      plugin.package,
      pluginKindLabel(plugin.id.split(":")[0]!),
      pluginState(plugin, switches).label,
    ].some((text) => text?.toLowerCase().includes(needle)),
  );
  return (
    <>
      <div className="plugin-search">
        <strong>
          Packages <span className="ds-hint">{filtered.length}</span>
        </strong>
        <input
          type="search"
          aria-label="Search plugins"
          value={query}
          onChange={(e) => search(e.target.value)}
          placeholder="Search plugins…"
        />
      </div>
      {filtered.length === 0 && <p role="status">No matching plugins</p>}
      {groupPlugins(filtered).map(({ name, plugins: group }) => (
        <section key={name} aria-label={name} data-plugin-group="">
          <SettingsSection>{name}</SettingsSection>
          {group.map((plugin) => {
            const { id, label, version, package: from } = plugin;
            const Icon =
              (
                {
                  "agent-provider": Bot,
                  "issue-provider": Link2,
                  "code-host": CodeXml,
                  stage: ShieldCheck,
                  "vm-provider": Server,
                  "event-source": Webhook,
                } as Record<string, typeof Box>
              )[id.split(":")[0]!] ?? Box;
            const { glyph, label: state, reason, works } = pluginState(plugin, switches);
            const about = [pluginKindLabel(id.split(":")[0]!), version && `v${version}`];
            return (
              <SettingsRow
                key={id}
                label={
                  <a href={pluginHref(id)}>
                    <Icon size={17} />
                    {label}
                  </a>
                }
                hint={
                  <>
                    {named.get(label)! > 1 && (
                      <>
                        {from ?? id}
                        <br />
                      </>
                    )}
                    {[about.filter(Boolean).join(" · "), reason, works && healthDetail(id, health)]
                      .filter(Boolean)
                      .join(" ")}
                  </>
                }
              >
                <div className="settings-panel-actions">
                  {(!works ||
                    !health?.[id] ||
                    plugin.state === "failed" ||
                    plugin.state === "waiting_for_restart") && (
                    <StatusGlyph state={glyph} label={state} />
                  )}
                  {(!works || health?.[id]) && (
                    <PluginHealthState id={id} works={works} health={health} />
                  )}
                  <WorkspaceSwitch
                    id={id}
                    engine={engine}
                    switches={switches}
                    disabled={disabled}
                    onChange={reload}
                  />
                  <ChevronRight size={15} />
                </div>
              </SettingsRow>
            );
          })}
        </section>
      ))}
    </>
  );
}
