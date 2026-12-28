import { useEffect, useRef, useState } from "react";
import { journalCaught } from "../journal";
import { Field, shownFields, valueText, type FormPart, type Values } from "./plugin-fields";
import { savePluginValues } from "./plugin-requests";
import { SettingsRow, SettingsSection } from "./ui/design";

export type OwnValues = { revision: number; values: Values };
/* Invariant: The server's words on one repository. With `checkAgain`, saving its values once more checks it. */
export type SavedValues = OwnValues & { note?: string; checkAgain?: boolean };
export type RepositoryPart = FormPart & { rows: (SavedValues & { repository: string })[] };
type Shown = ReturnType<typeof shownFields>[number];

/* Invariant: What counts without a value of one's own. The server puts the workspace's values among the defaults. */
function withoutOwn({ schema, workspaceDefault, key }: Shown, { defaults }: FormPart) {
  const value = valueText(schema, defaults[key]);
  if (workspaceDefault) return `workspace default (${value})`;
  return Object.hasOwn(defaults, key) ? `default (${value})` : null;
}

/* Why: Without a workspace's value a yes or no is a plain switch. "Use default" would be a third choice that means "off". */
const isSwitch = ({ schema, workspaceDefault }: Shown) =>
  schema.type === "boolean" && !workspaceDefault;

const savedValues = ({ revision, values, note, checkAgain }: SavedValues): SavedValues => ({
  revision,
  values,
  note,
  checkAgain,
});

/* Why: One person's settings and one repository's are the same form. Only the server decides who may save it. */
export function OwnValuesForm({
  engine,
  pluginId,
  repository,
  part,
  own,
  onSaved,
  onRefused,
  reload,
  close,
}: {
  engine: string;
  pluginId: string;
  repository?: string;
  part: FormPart;
  own: OwnValues;
  onSaved: (next: SavedValues) => void;
  onRefused?: (reason: string) => void;
  reload: () => Promise<void>;
  close?: () => void;
}) {
  // Invariant: The revision that the changes started from, so a value that someone saved meanwhile isn't overwritten.
  const [draft, setDraft] = useState<OwnValues>();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const form = useRef<HTMLFormElement>(null);
  const { revision, values } = draft ?? own;
  const fields = shownFields(part);
  useEffect(() => {
    if (close) form.current?.querySelector<HTMLElement>("input, select, textarea, button")?.focus();
  }, []);
  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setNote("");
    setError("");
    try {
      await action();
    } catch (caught) {
      journalCaught(caught, "plugin-own-values.run", null);
      setError(caught instanceof Error ? caught.message : "Try again.");
    } finally {
      setBusy(false);
    }
  };
  const save = () =>
    run(async () => {
      const body = { pluginId, repository, expectedRevision: revision, values };
      const next = await savePluginValues(engine, body).catch((refused: unknown) => {
        if (refused instanceof Error) onRefused?.(refused.message);
        throw refused;
      });
      onSaved(savedValues(next));
      setDraft(undefined);
      setNote("Saved.");
    });
  return (
    <form
      ref={form}
      aria-label={repository ? `Settings for ${repository}` : "Your settings"}
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      {fields.map((field) => {
        const { key, schema, label, help } = field;
        const isSet = Object.hasOwn(values, key);
        const fallback = withoutOwn(field, part);
        const typed = ["string", "integer", "number"].includes(schema.type ?? "");
        const choice =
          !!(schema.oneOf ?? schema.enum) || (schema.type === "boolean" && !isSwitch(field));
        const change = (next: unknown) => {
          const { [key]: _old, ...rest } = values;
          setNote("");
          setDraft({
            revision,
            values: next === undefined || next === "" ? rest : { ...rest, [key]: next },
          });
        };
        return (
          <SettingsRow
            key={key}
            label={label}
            hint={[help, typed && !choice && fallback && `Leave empty to use the ${fallback}.`]
              .filter(Boolean)
              .join(" ")}
          >
            <fieldset disabled={busy} className="min-w-0">
              <Field
                label={label}
                schema={schema}
                value={isSet || choice || typed ? values[key] : part.defaults[key]}
                set={change}
                unset={isSwitch(field) ? undefined : fallback ? `Use ${fallback}` : "Not set"}
              />
              {isSet && !typed && !choice && !isSwitch(field) && (
                <button
                  type="button"
                  className="btn compact"
                  data-variant="ghost"
                  onClick={() => change(undefined)}
                >
                  {fallback ? `Use ${fallback}` : "Reset"}
                </button>
              )}
            </fieldset>
          </SettingsRow>
        );
      })}
      {error && (
        <p role="alert">
          {error}{" "}
          <button
            className="btn compact"
            type="button"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await reload();
                setDraft(undefined);
              })
            }
          >
            Reload
          </button>
        </p>
      )}
      <p role="status" className="empty:hidden">
        {note}
      </p>
      {(draft || close) && (
        <div className="settings-panel-actions">
          <button className="btn primary" disabled={busy || !draft}>
            Save
          </button>
          <button
            className="btn"
            type="button"
            disabled={busy}
            onClick={() => (close ? close() : setDraft(undefined))}
          >
            {close ? "Cancel" : "Discard"}
          </button>
        </div>
      )}
    </form>
  );
}

export function RepositoryValues({
  engine,
  pluginId,
  part,
  admin,
  onSaved,
  reload,
}: {
  engine: string;
  pluginId: string;
  part: RepositoryPart;
  admin: boolean;
  onSaved: (repository: string, next: SavedValues) => void;
  reload: () => Promise<void>;
}) {
  const [editing, setEditing] = useState("");
  const [note, setNote] = useState("");
  const [checking, setChecking] = useState("");
  const [refused, setRefused] = useState<Record<string, string>>({});
  const refuse = (repository: string, reason = "") =>
    setRefused((current) => ({ ...current, [repository]: reason }));
  const table = useRef<HTMLDivElement>(null);
  const fields = shownFields(part);
  const row = part.rows.find(({ repository }) => repository === editing);
  // Why: The form is gone then, and a person on the keyboard goes on where they opened it.
  const close = () => {
    const buttons = table.current?.querySelectorAll<HTMLButtonElement>("button") ?? [];
    [...buttons].find(({ dataset }) => dataset.repository === editing)?.focus();
    setEditing("");
  };
  const saved = (repository: string, next: SavedValues, done: string) => {
    onSaved(repository, next);
    refuse(repository);
    setNote(done);
  };
  const checkAgain = async ({ repository, revision, values }: RepositoryPart["rows"][number]) => {
    setNote("");
    setChecking(repository);
    try {
      const body = { pluginId, repository, expectedRevision: revision, values };
      saved(
        repository,
        savedValues(await savePluginValues(engine, body)),
        `Checked ${repository}.`,
      );
    } catch (caught) {
      journalCaught(caught, "plugin-own-values.checkAgain", null);
      refuse(repository, caught instanceof Error ? caught.message : "Try again.");
    } finally {
      setChecking("");
    }
  };
  return (
    <section aria-label="Repositories">
      <SettingsSection>Repositories</SettingsSection>
      {part.rows.length === 0 ? (
        <p className="settings-empty">No repository is connected yet.</p>
      ) : (
        <div
          className="settings-table"
          role="region"
          aria-label="Settings for each repository"
          tabIndex={0}
          ref={table}
        >
          <table>
            <thead>
              <tr>
                <th scope="col">Repository</th>
                {fields.map(({ key, label }) => (
                  <th scope="col" key={key}>
                    {label}
                  </th>
                ))}
                {admin && (
                  <th scope="col">
                    <span className="sr-only">Change</span>
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {part.rows.map(({ repository, values, ...rest }) => (
                <tr key={repository}>
                  <th scope="row">
                    {repository}
                    {rest.note && <p>{rest.note}</p>}
                    {refused[repository] && editing !== repository && (
                      <p role="alert">{refused[repository]}</p>
                    )}
                  </th>
                  {fields.map((field) => {
                    const { key, schema } = field;
                    const own = Object.hasOwn(values, key);
                    const fallback = withoutOwn(field, part);
                    const text =
                      own || isSwitch(field)
                        ? valueText(schema, values[key] ?? part.defaults[key])
                        : (fallback ?? "Not set");
                    return (
                      <td key={key} data-repository-value={key}>
                        {own ? text : text.replace(/^./, (first) => first.toUpperCase())}
                      </td>
                    );
                  })}
                  {admin && (
                    <td className="settings-cell-end">
                      {rest.checkAgain && (
                        <button
                          className="btn compact"
                          type="button"
                          aria-label={`Check ${repository} again`}
                          disabled={checking !== ""}
                          onClick={() => void checkAgain({ repository, values, ...rest })}
                        >
                          Check again
                        </button>
                      )}{" "}
                      <button
                        className="btn compact"
                        type="button"
                        data-repository={repository}
                        aria-label={`Edit ${repository}`}
                        aria-expanded={editing === repository}
                        onClick={() => {
                          setNote("");
                          setEditing(repository);
                        }}
                      >
                        Edit
                      </button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p role="status" className="empty:hidden">
        {note}
      </p>
      {admin && row && (
        <>
          <h3 className="ds-settings-section">{row.repository}</h3>
          <OwnValuesForm
            key={row.repository}
            engine={engine}
            pluginId={pluginId}
            repository={row.repository}
            part={part}
            own={row}
            onSaved={(next) => {
              saved(row.repository, next, `Saved the settings for ${row.repository}.`);
              close();
            }}
            onRefused={(reason) => refuse(row.repository, reason)}
            reload={async () => {
              await reload();
              refuse(row.repository);
            }}
            close={close}
          />
        </>
      )}
    </section>
  );
}
