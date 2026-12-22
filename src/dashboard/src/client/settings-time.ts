import { esc } from "./format";

/** A short local time for a table cell. The year only shows when it is not this year. */
export function settingsTime(at: number): string {
  const date = new Date(at);
  const text = date.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    ...(date.getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" as const }),
    hour: "numeric",
    minute: "2-digit",
  });
  return `<time datetime="${date.toISOString()}" title="${esc(date.toLocaleString())}">${esc(text)}</time>`;
}
