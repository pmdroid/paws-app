import { journalCaught } from "../journal";
import type { StatusLink } from "../contract";

export function esc(value: string): string {
  return value.replace(/[&<>"']/g, (char) => {
    switch (char) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

export function durationLabel(ms: number): string {
  if (ms > 0 && ms < 60_000) return `${(ms / 1000).toFixed(1).replace(/\.0$/, "")}s`;
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes <= 0) return `${seconds}s`;
  return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
}

export function statePill(state: string, label: string): string {
  return `<span class="st ${esc(state)}">${esc(label)}</span>`;
}

export function clock(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" }).format(date);
}

export function utcClock(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString().slice(11, 16);
}

export function ago(iso: string, now: string): string {
  const delta = Date.parse(now) - Date.parse(iso);
  if (Number.isNaN(delta)) return "";
  const minutes = Math.max(0, Math.round(delta / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours}h ${rest}m ago` : `${hours}h ago`;
}

export function linkList(links: StatusLink[]): string {
  const rendered = links.flatMap((link) => {
    const href = safeHref(link.href);
    if (!href) return [];
    return [
      `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(link.label)}</a>`,
    ];
  });
  return rendered.join(' <span class="dim">·</span> ');
}

export function linkButtons(links: StatusLink[]): string {
  return links
    .flatMap((link) => {
      const href = safeHref(link.href);
      if (!href) return [];
      return [
        `<a class="btn" href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(link.label)}</a>`,
      ];
    })
    .join("");
}

export function safeHref(href: string): string | null {
  try {
    const url = new URL(href);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.toString();
  } catch (caughtError1) {
    journalCaught(caughtError1, "format.safeHref.toString", null);
    return null;
  }
}

export function httpsHref(href: string): string | null {
  const url = URL.canParse(href) ? new URL(href) : null;
  return url?.protocol === "https:" && !url.username && !url.password ? url.href : null;
}

export function clock24(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(date);
}

const HTTP = new Set(["http:", "https:"]);

export function parseEngineUrl(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (!HTTP.has(url.protocol) || url.username || url.password) return null;
  return url.toString();
}

export function plainTask(text: string): string {
  return text.replace(/(?<=[A-Za-z0-9._-])-[0-9A-HJKMNP-TV-Z]{26}\b/g, "");
}

export function decisionNote(text: string): string | null {
  const match = /\[([^\]\n]{1,80})\]\((\/dashboard\/issues\/[\w-]+(?:#risk)?)\)$/.exec(text);
  if (!match) return null;
  return `${esc(plainTask(text.slice(0, match.index)))}<a class="underline" href="${match[2]}">${esc(match[1]!)}</a>`;
}
