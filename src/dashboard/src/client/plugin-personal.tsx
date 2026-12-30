import { useEffect, useState } from "react";
import { journalCaught } from "../journal";
import {
  PluginActionBar,
  PluginFacts,
  type PluginAction,
  type PluginStatus,
} from "./plugin-actions";
import { shownFields, type FormPart } from "./plugin-fields";
import { OwnValuesForm, type OwnValues } from "./plugin-own-values";
import { pluginSettingsRequest } from "./plugin-requests";
import { renderMarkup } from "./theme";
import { SettingsSection } from "./ui/design";
import { workspaceReader } from "./workspace-identity";

type Personal = FormPart &
  OwnValues & { status: PluginStatus | undefined; actions: PluginAction[] };
type Entry = { id: string; label: string; member?: Personal };

/* Why: What a person sets for themselves in each plugin, with the same parts as the plugin's own page. */
export function PersonalPlugins({
  engine,
  onboarding = false,
  report,
}: {
  engine: string;
  onboarding?: boolean;
  report?: (entries: Entry[] | null) => void;
}) {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [error, setError] = useState("");
  const load = async () => {
    const { entries: next = [] }: { entries?: Entry[] } = await pluginSettingsRequest(
      engine,
      "GET",
    );
    setEntries(next);
    report?.(next);
  };
  useEffect(() => {
    load().catch((caught) => {
      report?.(null);
      journalCaught(caught, "plugin-personal.load", null);
      setError("Paws can’t read your plugin settings. Reload the page to try again.");
    });
  }, [engine]);
  return (
    <>
      {error && <p role="alert">{error}</p>}
      {entries.map(({ id, label, member }) => {
        if (
          !member ||
          (onboarding && !id.startsWith("code-host:") && !id.startsWith("issue-provider:"))
        )
          return null;
        const saved = ({ revision, values }: OwnValues) =>
          setEntries((current) =>
            current.map((entry) =>
              entry.id === id && entry.member
                ? { ...entry, member: { ...entry.member, revision, values } }
                : entry,
            ),
          );
        return (
          <section key={id} aria-label={label} data-personal-plugin={id}>
            <SettingsSection>{label}</SettingsSection>
            {onboarding &&
              id.startsWith("issue-provider:") &&
              member.actions.some((action) => action.id === "link") && (
                <p className="ds-hint">
                  Optional · Link your account to delegate issues. You can do this later in My
                  settings → Connections.
                </p>
              )}
            {shownFields(member).length > 0 && (
              <OwnValuesForm
                engine={engine}
                pluginId={id}
                part={member}
                own={member}
                onSaved={saved}
                reload={load}
              />
            )}
            <PluginFacts status={member.status}>
              <PluginActionBar engine={engine} pluginId={id} actions={member.actions} done={load} />
            </PluginFacts>
          </section>
        );
      })}
    </>
  );
}

export function mountPersonalPlugins(
  root: HTMLElement,
  report?: (entries: Entry[] | null) => void,
): void {
  renderMarkup(root, <PersonalPlugins engine="" key={workspaceReader()} report={report} />, {
    preserveEdits: false,
  });
}
