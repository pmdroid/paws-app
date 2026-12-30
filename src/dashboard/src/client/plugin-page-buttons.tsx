import { AlertDialog } from "@base-ui/react/alert-dialog";
import { useEffect, useRef, useState, type FormEvent } from "react";
import type {
  PluginField,
  PluginPageButton,
  PluginPageRow,
  PluginPressRequest,
  PluginPressResponse,
} from "../plugin-pages";
import { readCsrfToken } from "./csrf";
import { Field, type Schema, type Values } from "./plugin-fields";
import { pluginPageRequest } from "./plugin-page-requests";
import { fieldLabel } from "./plugin-page-values";
import { Button } from "./ui/button";

const WAIT_MS = 45_000;
const ONE_LINE = 300;
const NO_ANSWER = "Paws couldn't be reached. You can try again. Paws does this only once.";

/* Why: Changing a value starts with the value that the row has. */
const startValues = ({ fields }: PluginPageButton, row: PluginPageRow): Values =>
  Object.fromEntries(
    fields.flatMap(({ name, kind, required, schema }) => {
      const empty = required && kind === "boolean" ? false : undefined;
      const value = row.values[name] ?? (schema as { default?: unknown }).default ?? empty;
      return value === undefined ? [] : [[name, value]];
    }),
  );

const isText = ({ kind }: PluginField) => kind === "text" || kind === "link";

/* Why: An empty optional field isn't sent, unless the person emptied it. */
function sentValues({ fields }: PluginPageButton, values: Values, row: PluginPageRow): Values {
  return Object.fromEntries(
    fields.flatMap((field) => {
      const { name, required } = field;
      const value = values[name] ?? (isText(field) && required ? "" : undefined);
      const untouched = value === "" && !required && !row.values[name];
      return value === undefined || untouched ? [] : [[name, value]];
    }),
  );
}

const missingIn = ({ fields }: PluginPageButton, sent: Values) =>
  fields.filter(({ name, required, schema }) => {
    const value = sent[name];
    return required && (value === undefined || (value === "" && (schema as Schema).minLength));
  });

type Note = { text: string; bad: boolean };

export function RowButtons({
  plugin,
  buttons,
  row,
  changed,
}: {
  plugin: string;
  buttons: PluginPageButton[];
  row: PluginPageRow;
  changed(answer: PluginPressResponse | null): void;
}) {
  const [open, setOpen] = useState<PluginPageButton | null>(null);
  const [values, setValues] = useState<Values>({});
  const [asked, setAsked] = useState<PluginPageButton | null>(null);
  const [note, setNote] = useState<Note | null>(null);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  /* Invariant: The same request keeps its ID until an answer came, so a retry never acts twice. */
  const press = useRef<{ id: string; request: string } | null>(null);
  const shownNote = useRef<HTMLParagraphElement>(null);
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (open) form.current?.querySelector<HTMLElement>("input, select, textarea")?.focus();
  }, [open]);
  useEffect(() => {
    if (note) shownNote.current?.focus();
  }, [note]);

  const send = async (button: PluginPageButton) => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setAsked(null);
    setNote(null);
    const what: Omit<PluginPressRequest, "id"> = {
      ...{ row: row.id, revision: row.revision, button: button.id },
      form: sentValues(button, values, row),
    };
    const request = JSON.stringify(what);
    if (press.current?.request !== request) press.current = { id: crypto.randomUUID(), request };
    const answer = await pluginPageRequest<PluginPressResponse>(
      `/${encodeURIComponent(plugin)}/press`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-paws-csrf": readCsrfToken(document) },
        body: JSON.stringify({ id: press.current.id, ...what }),
        signal: AbortSignal.timeout(WAIT_MS),
      },
    );
    sending.current = false;
    setBusy(false);
    if (!("value" in answer)) {
      if (!answer.problem) return setNote({ text: NO_ANSWER, bad: true });
      press.current = null;
      setNote({ text: answer.error, bad: true });
      return changed(null);
    }
    press.current = null;
    const { kind, message } = answer.value.result;
    const good = kind === "saved" || kind === "done";
    if (good) setOpen(null);
    setNote({ text: message ?? (kind === "saved" ? "Saved." : "Done."), bad: !good });
    changed(answer.value);
  };
  const ask = (button: PluginPageButton) => {
    const missing = missingIn(button, sentValues(button, values, row));
    if (missing.length)
      return setNote({
        ...{ text: `Fill in ${missing.map(fieldLabel).join(", ")}.`, bad: true },
      });
    if (button.question) setAsked(button);
    else void send(button);
  };
  const choose = (button: PluginPageButton) => {
    setNote(null);
    if (!button.fields.length) return ask(button);
    setValues(startValues(button, row));
    setOpen(button);
  };
  const fitting = buttons.filter(({ id }) => row.buttons.includes(id));
  return (
    <div className="pp-buttons">
      {!open && fitting.length > 0 && (
        <div className="settings-panel-actions">
          {fitting.map((button) => (
            <Button
              key={button.id}
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => choose(button)}
            >
              {button.label}
            </Button>
          ))}
        </div>
      )}
      {open && (
        <form
          ref={form}
          className="settings-panel"
          aria-label={open.label}
          onSubmit={(event: FormEvent) => {
            event.preventDefault();
            ask(open);
          }}
        >
          {open.fields.map((field) => {
            const { name, required, kind } = field;
            const schema = field.schema as Schema;
            const label = fieldLabel(field);
            return (
              <div key={name} className="settings-panel-field">
                <span aria-hidden="true">
                  {label}
                  {!required && <small> (optional)</small>}
                </span>
                <Field
                  schema={schema}
                  label={required ? label : `${label} (optional)`}
                  value={values[name]}
                  set={(value) => setValues((before) => ({ ...before, [name]: value }))}
                  lines={kind === "text" && (schema.maxLength ?? Infinity) > ONE_LINE}
                  {...(required ? {} : { unset: "No value" })}
                />
                {schema.description && <small className="ds-hint">{schema.description}</small>}
              </div>
            );
          })}
          <div className="settings-panel-actions">
            <Button type="submit" disabled={busy}>
              {open.label}
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => {
                setOpen(null);
                setNote(null);
              }}
            >
              Cancel
            </Button>
          </div>
        </form>
      )}
      {busy && <p role="status">Working…</p>}
      {note && (
        <p
          ref={shownNote}
          tabIndex={-1}
          role={note.bad ? "alert" : "status"}
          className="pp-note"
          data-bad={note.bad || undefined}
        >
          {note.text}
        </p>
      )}
      <AlertDialog.Root open={asked !== null} onOpenChange={(shown) => !shown && setAsked(null)}>
        <AlertDialog.Portal>
          <AlertDialog.Backdrop className="palette-scrim" />
          <AlertDialog.Popup className="pp-dialog">
            <AlertDialog.Title>{asked?.label}</AlertDialog.Title>
            <AlertDialog.Description>{asked?.question}</AlertDialog.Description>
            <div className="settings-panel-actions">
              <Button type="button" onClick={() => asked && void send(asked)}>
                {asked?.label}
              </Button>
              <AlertDialog.Close render={<Button type="button" variant="outline" />}>
                Cancel
              </AlertDialog.Close>
            </div>
          </AlertDialog.Popup>
        </AlertDialog.Portal>
      </AlertDialog.Root>
    </div>
  );
}
