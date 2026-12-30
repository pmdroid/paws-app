import { ExternalLink } from "lucide-react";
import type { PluginField, PluginPageRow, PluginWork } from "../plugin-pages";
import { labelFor, type Schema } from "./plugin-fields";
import { routeHref } from "./route";

const LONG_TEXT = 80;
const TIME = { dateStyle: "medium", timeStyle: "short" } as const;

export const fieldLabel = ({ name, schema }: PluginField) => labelFor(name, schema as Schema);

export function optionsOf({ kind, schema }: PluginField): { value: unknown; label: string }[] {
  if (kind === "boolean")
    return [
      { value: true, label: "Yes" },
      { value: false, label: "No" },
    ];
  const { oneOf, enum: values = [] } = schema as Schema;
  return (oneOf ?? values.map((value) => ({ const: value, title: undefined }))).map((option) => ({
    value: option.const,
    label: option.title ?? String(option.const),
  }));
}

export function Time({ at }: { at: number }) {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return <>{at}</>;
  return (
    <time dateTime={date.toISOString()}>
      {new Intl.DateTimeFormat(undefined, TIME).format(date)}
    </time>
  );
}

export function WorkLink({ work }: { work: PluginWork }) {
  return (
    <a className="pp-link" href={routeHref({ view: "issues", id: work.key })}>
      <code>{work.key}</code> {work.title}
    </a>
  );
}

export const isLong = (value: unknown) =>
  typeof value === "string" && (value.length > LONG_TEXT || value.includes("\n"));

/* Security: The server decides which addresses may open. Everything else that a plugin wrote is plain text. */
export function FieldValue({ field, row }: { field: PluginField; row: PluginPageRow }) {
  const { name, kind } = field;
  if (kind === "work" && name in row.work) {
    const work = row.work[name];
    return work ? (
      <WorkLink work={work} />
    ) : (
      <span className="pp-none">You can't see this work</span>
    );
  }
  const value = row.values[name];
  if (value === undefined || value === null || value === "")
    return (
      <span className="pp-none">
        <span aria-hidden="true">–</span>
        <span className="sr-only">No value</span>
      </span>
    );
  const address = row.links[name];
  if (address)
    return (
      <a
        className="pp-link"
        href={address}
        title={address}
        target="_blank"
        rel="noopener noreferrer"
      >
        {new URL(address).host}
        <ExternalLink size={12} aria-hidden="true" />
        <span className="sr-only"> (opens in a new tab)</span>
      </a>
    );
  if (kind === "choice" || kind === "boolean")
    return <>{optionsOf(field).find((option) => option.value === value)?.label ?? String(value)}</>;
  if (kind === "number" && typeof value === "number")
    return <>{new Intl.NumberFormat().format(value)}</>;
  if (kind === "time" && typeof value === "number") return <Time at={value} />;
  return <>{String(value)}</>;
}
