import type { ActivityKind } from "../contract";
import { esc } from "./format";

/**
 * The agent transcript feed, as the issue page and the full transcript page draw it: one entry
 * per update with an icon on a vertical line, a bold title and its time, then a paragraph or a
 * fold that holds output, a diff or the rest of a long update.
 */
export type FeedIcon =
  | "agent"
  | "terminal"
  | "edit"
  | "note"
  | "pass"
  | "running"
  | "error"
  | "input";

const SHAPES: Record<FeedIcon, string> = {
  agent: '<path d="m6.5 2 1.4 4.4L12 8l-4.1 1.5L6.5 14 5 9.5 1 8l4-1.6Z M13 1v4m-2-2h4"/>',
  terminal: '<rect x="1" y="2" width="14" height="12" rx="2"/><path d="m4 6 2 2-2 2m5 0h3"/>',
  edit: '<path d="m2 14 1-4L12 1l3 3-9 9zM10 3l3 3"/>',
  note: '<path d="M2 3h12v9H6l-4 3z"/>',
  pass: '<circle class="issue-feed-fill" cx="8" cy="8" r="6"/><path class="issue-feed-tick" d="m5.4 8 1.7 1.8 3.6-4"/>',
  running:
    '<circle cx="8" cy="8" r="6"/><path class="issue-feed-fill" stroke="none" d="M8 4a4 4 0 0 1 0 8Z"/>',
  error: '<circle cx="8" cy="8" r="6"/><path d="m6 6 4 4m0-4-4 4"/>',
  input: '<circle cx="8" cy="8" r="6"/><circle class="issue-feed-fill" cx="8" cy="8" r="1.5"/>',
};

export function feedIcon(icon: FeedIcon): string {
  return `<svg class="issue-feed-icon" data-feed-icon="${icon}" viewBox="0 0 16 16" aria-hidden="true">${SHAPES[icon]}</svg>`;
}

/** How one update reads in the feed: its icon, its title, and whether its text is a paragraph. */
export interface FeedKind {
  icon: FeedIcon;
  /** A fixed title ("Agent"); without one the update's first line is the title. */
  title: string | null;
  /** The fold label for whatever follows the first line. */
  rest: string;
}

/**
 * The feed's reading of an update kind. The full transcript page gets agent messages as `system`
 * lines, while on the issue page `system` is Paws reporting a step such as a started run.
 */
export function feedKind(kind: ActivityKind, agentSystem = false): FeedKind {
  if (kind === "thought" || (kind === "system" && agentSystem))
    return { icon: "agent", title: "Agent", rest: "Full update" };
  if (kind === "elicitation") return { icon: "input", title: "Agent asked", rest: "Full question" };
  if (kind === "tool" || kind === "action")
    return { icon: "terminal", title: null, rest: "Command output" };
  if (kind === "ok") return { icon: "pass", title: null, rest: "Full result" };
  if (kind === "err") return { icon: "error", title: null, rest: "View failure log" };
  if (kind === "prompt") return { icon: "note", title: null, rest: "Full reply" };
  return { icon: "running", title: null, rest: "Details" };
}

/** One entry: `title` and `body` are markup the caller has already escaped. */
export function feedEntry(input: {
  icon: FeedIcon;
  title: string;
  time: string;
  body: string;
  kind: string;
}): string {
  return `<article class="issue-feed-entry" data-feed-kind="${input.kind}" tabindex="-1">${feedIcon(input.icon)}<div class="issue-feed-head"><b>${input.title}</b>${input.time}</div>${input.body}</article>`;
}

/**
 * A fold with its label, a detail at the right and its content. `toggle` keeps the open state
 * outside the markup, through the page's section-toggle action, so a refresh keeps it.
 */
export function feedFold(input: {
  label: string;
  detail: string;
  content: string;
  open: boolean;
  toggle?: string;
}): string {
  const toggle = input.toggle
    ? ` data-action="section-toggle" data-item="${input.toggle}" data-attempt="1" data-open="${input.open}"`
    : "";
  return `<details class="issue-feed-fold"${input.open ? " open" : ""}><summary${toggle}><span class="issue-feed-label">${input.label}</span><small class="issue-feed-detail">${input.detail}</small></summary>${input.content}</details>`;
}

/** A diff's lines, each a block coloured by whether it adds, removes or names a file or hunk. */
export function feedDiff(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      const kind = /^(?:\+\+\+|---)/.test(line)
        ? "file"
        : line.startsWith("+")
          ? "add"
          : line.startsWith("-")
            ? "del"
            : line.startsWith("@@")
              ? "hunk"
              : "same";
      return `<span class="issue-feed-diff" data-diff="${kind}">${esc(line)}</span>`;
    })
    .join("");
}
