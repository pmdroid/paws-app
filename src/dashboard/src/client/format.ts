import { journalCaught } from "../journal";
import type {
  HeldReason,
  ItemState,
  StatusLink,
  StatusItem,
  StatusQueuePosition,
} from "../contract";

const ITEM_LABEL: Record<ItemState, string> = {
  queued: "Queued",
  planning: "Planning",
  running: "Running",
  awaiting_input: "Awaiting input",
  verifying: "Verifying",
  merge_queue: "In merge queue",
  merged: "Merged",
  completed: "Completed",
  stopped: "Stopped",
  needs_human: "Needs a person",
};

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

export function itemLabel(state: ItemState): string {
  return ITEM_LABEL[state];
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

export function avatar(name: string, small = false): string {
  return `<span class="av${small ? " sm" : ""}" title="${esc(name)}">${esc(initials(name))}</span>`;
}

export function clock(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" }).format(date);
}

/** Hours and minutes in UTC, as the Linear pause line shows them. */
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

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).slice(0, 2);
  const letters = parts.map((part) => part[0] ?? "").join("");
  return letters.toUpperCase() || "?";
}

const PLACES = [
  "First",
  "Second",
  "Third",
  "Fourth",
  "Fifth",
  "Sixth",
  "Seventh",
  "Eighth",
  "Ninth",
  "Tenth",
];

/** "Second in the acme/platform queue". Matches the Linear update. */
export function mergeQueueLine(queue: { position: number; repository: string }): string {
  const tens = queue.position % 100;
  const suffix =
    tens >= 11 && tens <= 13 ? "th" : (["th", "st", "nd", "rd"][queue.position % 10] ?? "th");
  return `${PLACES[queue.position - 1] ?? `${queue.position}${suffix}`} in the ${queue.repository} queue`;
}

type WaitingItem = Pick<StatusItem, "state" | "held" | "blockers" | "queue" | "project">;

export function waitReason(item: WaitingItem): string | null {
  if (item.state !== "queued") return null;
  const held = heldLine(item);
  if (held) return held;
  const blockers = item.blockers;
  if (blockers.length) return `Blocked by ${blockers.join(", ")}`;
  if (item.queue?.ownerCap) return `Waiting: ${capLine(item, item.queue.ownerCap)}`;
  return item.queue?.waitingFor?.kind === "slots"
    ? "Waiting for a free runner"
    : "Waiting to start";
}

const HELD_LINES: Record<HeldReason, string> = {
  blocked: "blocked by another issue",
  project: "its project has not released it yet",
  reconciling: "Linear changes are still syncing",
  snapshot: "reading its dependencies from Linear",
  cap: "its owner already runs the most items at once",
  slot: "no free slot on any runner",
  workspace: "no Linear workspace is configured",
  overlap: "another item that changes the same conflict-prone files has to merge first",
  paused: "new starts in its repository are paused",
};

export function heldLine(item: WaitingItem): string | null {
  const held = item.state === "queued" ? item.held : undefined;
  if (!held) return null;
  if (held.reason === "blocked" && held.blockers.length)
    return `Waiting: blocked by ${held.blockers.join(", ")}`;
  if (held.reason === "overlap" && held.blockers[0]) {
    const names = [...new Set((held.files ?? []).map((path) => path.split("/").pop()!))];
    return `Held: waiting for ${held.blockers[0]} to merge${names.length ? ` (both change ${names.join(", ")})` : ""}`;
  }
  if (held.reason === "slot" && held.blockers[0]) return `Waiting: ${held.blockers[0]}`;
  if (held.reason === "paused" && held.blockers[0]) return held.blockers[0];
  if (held.reason === "cap" && item.queue?.ownerCap)
    return `Waiting: ${capLine(item, item.queue.ownerCap)}`;
  return `Waiting: ${HELD_LINES[held.reason]}`;
}

export function capLine(item: Pick<StatusItem, "project">, cap: number): string {
  return `its ${item.project ? "project" : "owner"} already runs ${cap} ${cap === 1 ? "item" : "items"}, the most at once`;
}

/** "Queued, 2nd in line. 4 of 4 runner slots are busy." Matches the Linear thought. */
export function queueLine(queue: StatusQueuePosition): string {
  const tens = queue.position % 100;
  const suffix =
    tens >= 11 && tens <= 13 ? "th" : (["th", "st", "nd", "rd"][queue.position % 10] ?? "th");
  const slots = queue.totalSlots === 1 ? "runner slot" : "runner slots";
  return `Queued, ${queue.position}${suffix} in line. ${queue.busySlots} of ${queue.totalSlots} ${slots} ${queue.busySlots === 1 ? "is" : "are"} busy.`;
}

export function queueHeading(queue: StatusQueuePosition): string {
  const waiting = queue.waitingFor;
  if (!waiting) return queueLine(queue);
  const until = waiting.until === undefined ? "" : clock24(new Date(waiting.until).toISOString());
  return until ? `${waiting.text} until ${until}` : waiting.text;
}

export function skillVersionLabel(version: string): string {
  return /^[0-9a-f]{40}$/.test(version) ? version.slice(0, 7) : version;
}

/** Hours and minutes on a 24-hour clock in local time, such as 22:40. */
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

export function waitingLabel(tasks: number, runner: string): string {
  return `Waiting for ${tasks} running ${tasks === 1 ? "item" : "items"} on ${runner}`;
}

/** Drops the internal ULID from a task name such as `PAS-367-01M5…`, keeping `PAS-367`. */
export function plainTask(text: string): string {
  return text.replace(/\b([A-Z][A-Z0-9]*-\d+)-[0-9A-HJKMNP-TV-Z]{26}\b/g, "$1");
}
