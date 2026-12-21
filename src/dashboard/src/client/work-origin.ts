import type { StatusItem, StatusItemOrigin } from "../contract";
import { ago, esc } from "./format";

const WAYS: Record<StatusItemOrigin["via"], string> = { mcp: "MCP" };

/** "Added by ada through “Claude”", as plain text. The client name never becomes markup. */
export function originText(origin: StatusItemOrigin): string {
  return `Added by ${origin.proposedBy} through \u201c${origin.client}\u201d`;
}

function startText(start: StatusItem["start"], generatedAt: string): string {
  if (start === undefined) return "";
  return start.state === "requested"
    ? `Start requested ${ago(start.requestedAt, generatedAt)}, waiting for a person to start it.`
    : `Started by ${start.owner} ${ago(start.startedAt, generatedAt)}.`;
}

/** The work item page's line on who added the work and through which client, then its start. */
export function originLine(
  item: Pick<StatusItem, "origin" | "start">,
  generatedAt: string,
): string {
  if (item.origin === undefined) return "";
  const start = startText(item.start, generatedAt);
  return `<p class="issue-origin" data-issue-origin>${esc(originText(item.origin))}.${start ? ` <span>${esc(start)}</span>` : ""}</p>`;
}

/** The mark on a list row for work added through MCP. */
export function originMark(item: Pick<StatusItem, "origin">): string {
  if (item.origin === undefined) return "";
  return `<span class="issue-origin-mark" title="${esc(originText(item.origin))}" data-issue-origin-mark>via ${WAYS[item.origin.via]}</span>`;
}
