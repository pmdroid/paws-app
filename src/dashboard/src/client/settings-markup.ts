import type { ItemState } from "../contract";
import { esc } from "./format";
import { renderMarkup } from "./theme";
import { statusGlyph } from "./ui/design-markup";

const STATUS: Record<"ok" | "bad" | "attention" | "off", ItemState> = {
  ok: "awaiting_input",
  bad: "needs_human",
  attention: "awaiting_input",
  off: "queued",
};

/** A colored glyph with neutral text, for a connection or check result in a settings row. */
export function settingsStatus(state: keyof typeof STATUS, label: string): string {
  const glyph = statusGlyph({ state: STATUS[state], label });
  return state === "ok" ? `<span class="settings-ok">${glyph}</span>` : glyph;
}

/** The small bordered label in a page header, such as "From the repository" or "View only". */
export function settingsTag(label: string): string {
  return `<span class="settings-tag">${esc(label)}</span>`;
}

/** Fills the top right of the settings page header. The slot is empty again on the next page. */
export function paintSettingsActions(html: string): void {
  const slot = document.querySelector("#settings-head-actions");
  if (slot) renderMarkup(slot, html);
}

/** Read-only facts under one row label. Values are HTML. */
export function settingsFacts(facts: readonly (readonly [string, string])[]): string {
  return `<div data-design-primitive><dl class="settings-facts">${facts
    .map(
      ([label, value]) =>
        `<div><dt>${esc(label)}</dt><dd><div class="ds-markup-slot">${value}</div></dd></div>`,
    )
    .join("")}</dl></div>`;
}

/** A narrow number input with its unit beside it and the default beneath. */
export function settingsNumber(field: {
  id: string;
  name: string;
  value: number | string | null;
  unit: string;
  min?: number;
  max?: number;
  step?: number | "any";
  hint?: string;
  required?: boolean;
  disabled?: boolean;
}): string {
  const limits = (["min", "max", "step"] as const)
    .map((name) => (field[name] === undefined ? "" : ` ${name}="${field[name]}"`))
    .join("");
  const note = field.hint ? `${field.id}-default` : "";
  return `<div class="settings-number"><input id="${esc(field.id)}" name="${esc(field.name)}" type="number" inputmode="decimal" value="${esc(String(field.value ?? ""))}"${limits}${note ? ` aria-describedby="${esc(note)}"` : ""}${field.required ? " required" : ""}${field.disabled ? " disabled" : ""}><span class="settings-unit">${esc(field.unit)}</span></div>${field.hint ? `<p class="ds-hint" id="${esc(note)}">${esc(field.hint)}</p>` : ""}`;
}

/** A 4px accent bar with a label on the left and the amount on the right. */
export function settingsUsage(usage: {
  label: string;
  value: string;
  used: number;
  limit: number;
}): string {
  const percent =
    usage.limit > 0 ? Math.min(100, Math.max(0, (usage.used / usage.limit) * 100)) : 0;
  return `<div data-design-primitive><div class="settings-usage"><div><span>${esc(usage.label)}</span><strong>${esc(usage.value)}</strong></div><svg viewBox="0 0 100 4" preserveAspectRatio="none" role="img" aria-label="${esc(`${usage.label}: ${usage.value}`)}"><rect class="settings-usage-track" width="100" height="4"/><rect class="settings-usage-fill" width="${percent.toFixed(2)}" height="4"/></svg></div></div>`;
}

/** The compact bordered table. Cells are HTML; `attributes` goes on the row's `<tr>`. */
export function settingsTable(table: {
  label: string;
  columns: readonly { label: string; hidden?: boolean; end?: boolean }[];
  rows: readonly { cells: readonly string[]; attributes?: string }[];
  empty: string;
}): string {
  if (table.rows.length === 0) return `<p class="settings-empty">${esc(table.empty)}</p>`;
  const end = (index: number) => (table.columns[index]?.end ? ' class="settings-cell-end"' : "");
  return `<div data-design-primitive><div class="settings-table" role="region" aria-label="${esc(table.label)}" tabindex="0"><table><thead><tr>${table.columns
    .map(
      (column, index) =>
        `<th scope="col"${end(index)}>${column.hidden ? `<span class="sr-only">${esc(column.label)}</span>` : esc(column.label)}</th>`,
    )
    .join("")}</tr></thead><tbody>${table.rows
    .map(
      (row) =>
        `<tr${row.attributes ? ` ${row.attributes}` : ""}>${row.cells
          .map((cell, index) => `<td${end(index)}><div class="ds-markup-slot">${cell}</div></td>`)
          .join("")}</tr>`,
    )
    .join("")}</tbody></table></div></div>`;
}
