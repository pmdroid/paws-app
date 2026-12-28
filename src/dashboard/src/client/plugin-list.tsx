import { groupPlugins, pluginKindLabel } from "./plugin-groups";
import { pluginHref } from "./plugin-requests";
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
  admin: boolean;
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
  const health = usePluginHealth(engine, listing);
  const { entries, switches, admin } = listing;
  // Why: A tracker or agent that Paws got without a package can still be turned off here.
  const plugins = [
    ...new Map<string, PluginSummary>(
      [...(switches?.entries ?? []), ...entries].map((plugin) => [plugin.id, plugin]),
    ).values(),
  ];
  const named = new Map<string, number>();
  for (const { label } of plugins) named.set(label, (named.get(label) ?? 0) + 1);
  if (!plugins.length) return <p className="settings-empty">No plugins installed yet.</p>;
  return groupPlugins(plugins).map(({ name, plugins: group }) => (
    <section key={name} aria-label={name} data-plugin-group="">
      <SettingsSection>{name}</SettingsSection>
      {group.map((plugin) => {
        const { id, label, version, package: from } = plugin;
        const { glyph, label: state, reason, works } = pluginState(plugin, switches);
        const about = [pluginKindLabel(id.split(":")[0]!), version && `version ${version}`];
        return (
          <SettingsRow
            key={id}
            label={<a href={pluginHref(id)}>{label}</a>}
            hint={
              <>
                {named.get(label)! > 1 && (
                  <>
                    {from ?? id}
                    <br />
                  </>
                )}
                {[
                  `${about.filter(Boolean).join(" · ")}.`,
                  reason,
                  works && healthDetail(id, health),
                ]
                  .filter(Boolean)
                  .join(" ")}
              </>
            }
          >
            <div className="settings-panel-actions">
              <StatusGlyph state={glyph} label={state} />
              <PluginHealthState id={id} works={works} health={health} />
              <WorkspaceSwitch
                id={id}
                engine={engine}
                switches={switches}
                admin={admin}
                disabled={disabled}
                onChange={reload}
              />
            </div>
          </SettingsRow>
        );
      })}
    </section>
  ));
}
