import { SettingsChoice } from "./ui/design";
import { Button } from "./ui/button";
import { Textarea } from "./ui/textarea";

export type Values = Record<string, unknown>;
export type Schema = {
  type?: string;
  title?: string;
  description?: string;
  enum?: unknown[];
  oneOf?: { const?: unknown; title?: string; description?: string }[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  properties?: Record<string, Schema>;
  items?: Schema;
  maxItems?: number;
  minItems?: number;
  /* Why: How a plugin wants the value shown, such as a number that is a time. */
  shows?: string;
};

const MINUTE = 60_000;
/* Why: The date field of a browser knows no time zone, so it holds the clock of the person. */
const localTime = (at: number) =>
  new Date(at - new Date(at).getTimezoneOffset() * MINUTE).toISOString().slice(0, 16);
export type FormPart = {
  schema: Schema | false;
  scope?: "installation" | "workspace";
  fields?: {
    id: string;
    label?: string;
    help?: string;
    scope?: "installation" | "workspace" | "member" | "repository";
    workspaceDefault?: boolean;
  }[];
  defaults: Values;
};
const unsupported =
  "Paws can’t show this setting in a form. A value that is already saved stays as it is.";
export const labelFor = (key: string, schema: Schema) =>
  typeof schema?.title === "string"
    ? schema.title
    : key.replace(/[-_]/g, " ").replace(/^./, (c) => c.toUpperCase());

export function Field({
  schema: s,
  value,
  set,
  label,
  level = 0,
  unset,
  lines,
}: {
  schema: Schema;
  value: unknown;
  set: (value: unknown) => void;
  label: string;
  level?: number;
  /* Invariant: Names what counts without a value here, and lets a person choose that again. */
  unset?: string;
  /* Why: A text with several lines would lose its line breaks in a one-line field. */
  lines?: boolean;
}) {
  if (level > 5 || !s || typeof s !== "object") return <p>{unsupported}</p>;
  const choices =
    s.oneOf ??
    s.enum?.map((choice) => ({ const: choice, title: undefined })) ??
    (s.type === "boolean" && unset !== undefined
      ? [
          { const: true, title: "On" },
          { const: false, title: "Off" },
        ]
      : undefined);
  if (
    choices?.length &&
    choices.every((v) => ["number", "string", "boolean"].includes(typeof v.const))
  )
    return (
      <select
        aria-label={label}
        value={choices.findIndex((choice) => choice.const === value)}
        onChange={(e) => set(choices[Number(e.target.value)]?.const)}
      >
        <option disabled={unset === undefined} value="-1">
          {unset ?? "Choose a value"}
        </option>
        {choices.map((v, i) => (
          <option key={i} value={i}>
            {v.title ?? String(v.const)}
          </option>
        ))}
      </select>
    );
  if (s.shows === "repository")
    return <p>You can’t start work in any repository. An admin connects one in the settings.</p>;
  if (s.type === "boolean")
    return (
      <SettingsChoice
        kind="toggle"
        aria-label={label}
        label={value === true ? "On" : "Off"}
        checked={value === true}
        onChange={(e) => set(e.target.checked)}
      />
    );
  if (s.shows === "time")
    return (
      <input
        aria-label={label}
        type="datetime-local"
        value={typeof value === "number" ? localTime(value) : ""}
        onChange={(e) => set(e.target.value ? new Date(e.target.value).getTime() : undefined)}
      />
    );
  if (s.type === "string" && lines)
    return (
      <Textarea
        aria-label={label}
        minLength={s.minLength}
        maxLength={s.maxLength}
        value={String(value ?? "")}
        onChange={(e) => set(e.target.value)}
      />
    );
  if (s.type === "string")
    return (
      <input
        aria-label={label}
        type="text"
        minLength={s.minLength}
        maxLength={s.maxLength}
        value={String(value ?? "")}
        onChange={(e) => set(e.target.value)}
      />
    );
  if (s.type === "integer" || s.type === "number")
    return (
      <input
        aria-label={label}
        type="number"
        min={s.minimum}
        max={s.maximum}
        step={s.type === "integer" ? 1 : "any"}
        value={String(value ?? "")}
        onChange={(e) => set(e.target.value === "" ? undefined : e.target.valueAsNumber)}
      />
    );
  if (s.type === "object" && s.properties && Object.keys(s.properties).length <= 24) {
    const obj = (value ?? {}) as Values;
    return (
      <div className="settings-panel">
        {Object.entries(s.properties).map(([k, child]) => (
          <div key={k} className="settings-panel-field">
            <span>{labelFor(k, child)}</span>
            <Field
              schema={child}
              level={level + 1}
              label={label + " " + k}
              value={obj[k]}
              set={(next) => set({ ...obj, [k]: next })}
            />
          </div>
        ))}
      </div>
    );
  }
  if (s.type === "array" && s.items && s.maxItems !== undefined && s.maxItems <= 50) {
    const list = Array.isArray(value) ? value : [];
    return (
      <div className="settings-panel">
        {list.map((item, i) => (
          <div key={i} className="settings-panel-actions">
            <Field
              schema={s.items!}
              value={item}
              label={label + " " + (i + 1)}
              level={level + 1}
              set={(next) => set(list.map((v, j) => (i === j ? next : v)))}
            />
            <Button
              variant="outline"
              size="compact"
              disabled={list.length <= (s.minItems ?? 0)}
              onClick={() => set(list.filter((_, j) => j !== i))}
            >
              Remove item
            </Button>
          </div>
        ))}
        <Button
          variant="outline"
          size="compact"
          disabled={list.length >= s.maxItems}
          onClick={() =>
            set([
              ...list,
              s.items?.enum?.[0] ??
                (s.items?.type === "boolean" ? false : s.items?.type === "object" ? {} : ""),
            ])
          }
        >
          Add item
        </Button>
      </div>
    );
  }
  if (s.type === "object")
    return (
      <textarea
        aria-label={label}
        rows={6}
        defaultValue={JSON.stringify(value ?? {}, null, 2)}
        onChange={(e) => {
          try {
            const next = JSON.parse(e.target.value);
            e.target.setCustomValidity("");
            set(next);
          } catch {
            e.target.setCustomValidity("Enter a JSON object.");
            e.target.reportValidity();
          }
        }}
      />
    );
  return <p>{unsupported}</p>;
}

/* Why: A closed list shows only the titles, so what each choice means stands next to the setting. */
function helpFor({ description, oneOf = [] }: Schema) {
  const choices = oneOf.flatMap((choice) =>
    choice.title && choice.description ? [`${choice.title}: ${choice.description}`] : [],
  );
  return [description, ...choices].filter(Boolean).join(" ") || undefined;
}

/* Why: The plugin's own order, labels and help come first. A field it doesn't describe follows with the schema's words. */
export function shownFields({ schema: whole, scope, fields = [] }: FormPart) {
  const properties = (whole && whole.properties) || {};
  const named = fields.filter(({ id }) => Object.hasOwn(properties, id));
  const rest = Object.keys(properties)
    .filter((key) => !named.some(({ id }) => id === key))
    .map((id): (typeof named)[number] => ({ id }));
  return [...named, ...rest].map((field) => ({
    key: field.id,
    schema: properties[field.id]!,
    label: field.label ?? labelFor(field.id, properties[field.id]!),
    help: field.help ?? helpFor(properties[field.id]!),
    scope: field.scope ?? scope,
    workspaceDefault: field.workspaceDefault === true,
  }));
}

/* Why: Someone who can't change a setting reads its value as text, not in a form that does nothing. */
export function valueText(schema: Schema, value: unknown): string {
  if (value === undefined || value === null || value === "") return "Not set";
  const choice = schema.oneOf?.find((option) => option.const === value);
  if (choice?.title) return choice.title;
  if (typeof value === "boolean") return value ? "On" : "Off";
  if (Array.isArray(value))
    return value.map((item) => valueText(schema.items ?? {}, item)).join(", ") || "None";
  if (typeof value === "object")
    return Object.entries(value)
      .map(([key, item]) => {
        const child = schema.properties?.[key] ?? {};
        return `${labelFor(key, child)}: ${valueText(child, item)}`;
      })
      .join(" · ");
  return String(value);
}
