import type { PluginField } from "../plugin-pages";
import { Field, type Schema, type Values } from "./plugin-fields";
import { fieldLabel } from "./plugin-page-values";

const ONE_LINE = 300;

/* Invariant: The rows of a form from the server. Its fields carry their own words and limits. */
export function FormFields({
  fields,
  values,
  set,
}: {
  fields: readonly PluginField[];
  values: Values;
  set(change: (before: Values) => Values): void;
}) {
  return fields.map((field) => {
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
          set={(value) => set((before) => ({ ...before, [name]: value }))}
          lines={kind === "text" && (schema.maxLength ?? Infinity) > ONE_LINE}
          {...(required ? {} : { unset: "No value" })}
        />
        {schema.description && <small className="ds-hint">{schema.description}</small>}
      </div>
    );
  });
}
