import { esc } from "./format";

export function settingsDate(date: Date): string {
  return date.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    ...(date.getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" as const }),
    hour: "numeric",
    minute: "2-digit",
  });
}

export function settingsTime(at: number): string {
  const date = new Date(at);
  return `<time datetime="${date.toISOString()}" title="${esc(date.toLocaleString())}">${esc(settingsDate(date))}</time>`;
}
