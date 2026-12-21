import type { ItemState, RunState, StatusActivity, StatusRun } from "../contract";
import { clock24, esc } from "./format";
import { feedEntry, feedFold, feedKind } from "./issue-feed";
import type { IssueStatusKind } from "./issue-status";
import {
  sessionMessageDraft,
  sessionMessageSending,
  sessionMessageStatus,
} from "./session-message";

/** The most agent updates the issue page shows; the full transcript keeps the rest. */
export const TIMELINE_LIMIT = 20;
/** The most lines and characters of one entry's output shown once it is expanded. */
export const OUTPUT_LINES = 40;
export const OUTPUT_CHARS = 4000;
/** A one-line summary is cut here; the rest is behind the entry's fold. */
const SUMMARY_CHARS = 240;

export interface TranscriptPreviewInput {
  run: StatusRun | undefined;
  /** Paws has had no recent report from the run, so the latest updates may be missing. */
  disconnected: boolean;
  transcriptHref: string | null;
  /**
   * Whether a fold is open; kept outside the markup so a refresh keeps it. `fallback` is the
   * fold's default: diffs start open, output and long updates closed.
   */
  open: (key: string, fallback: boolean) => boolean;
  /** Text as people read it (internal path ids shortened). */
  plain: (text: string) => string;
}

const DIFF_LINE = /^(?:diff --git |@@ -\d|--- (?:a\/|\/dev\/null)|\+\+\+ (?:b\/|\/dev\/null))/m;

/** A diff preview, a command's output, or the rest of a long agent update. */
export function entryBodyKind(entry: StatusActivity, body: string): "diff" | "output" | "text" {
  if (DIFF_LINE.test(body) || DIFF_LINE.test(entry.text)) return "diff";
  return entry.kind === "tool" || entry.kind === "err" || entry.kind === "action"
    ? "output"
    : "text";
}

/** The first line as the summary, and whatever follows it. */
export function splitEntry(text: string): { summary: string; body: string } {
  const trimmed = text.trim();
  const split = trimmed.indexOf("\n");
  const first = split < 0 ? trimmed : trimmed.slice(0, split);
  if (first.length > SUMMARY_CHARS) {
    const cut = first.slice(0, SUMMARY_CHARS).replace(/\s+\S*$/, "");
    return { summary: `${cut}…`, body: trimmed };
  }
  return { summary: first, body: split < 0 ? "" : trimmed.slice(split + 1).replace(/^\n+/, "") };
}

/**
 * At most `OUTPUT_LINES` lines and `OUTPUT_CHARS` characters: a diff keeps its start, command
 * output keeps its end, where errors usually are.
 */
export function boundOutput(
  body: string,
  keep: "head" | "tail",
): { text: string; shown: number; total: number } {
  const lines = body.split("\n");
  const total = lines.length;
  let kept = keep === "head" ? lines.slice(0, OUTPUT_LINES) : lines.slice(-OUTPUT_LINES);
  let text = kept.join("\n");
  if (text.length > OUTPUT_CHARS) {
    text = keep === "head" ? text.slice(0, OUTPUT_CHARS) : text.slice(-OUTPUT_CHARS);
    kept = text.split("\n");
  }
  return { text, shown: text.length < body.length ? kept.length : total, total };
}

function diffHtml(text: string): string {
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

const lines = (count: number) => `${count} ${count === 1 ? "line" : "lines"}`;

function entryHtml(
  entry: StatusActivity,
  key: string,
  input: Pick<TranscriptPreviewInput, "open" | "plain" | "transcriptHref">,
): string {
  const text = input.plain(entry.text);
  const { summary, body } = splitEntry(text);
  const kind = feedKind(entry.kind);
  const bodyKind = body ? entryBodyKind(entry, body) : "text";
  const time = Number.isNaN(Date.parse(entry.at))
    ? ""
    : `<time datetime="${esc(entry.at)}" title="${esc(entry.at)}">${esc(clock24(entry.at))}</time>`;
  // A fixed title ("Agent") puts the update's first line in a paragraph under it.
  const title = esc(kind.title ?? summary);
  const paragraph = kind.title && summary ? `<p class="issue-feed-text">${esc(summary)}</p>` : "";
  const icon = bodyKind === "diff" ? "edit" : kind.icon;
  if (!body) return feedEntry({ icon, title, time, body: paragraph, kind: esc(entry.kind) });
  const bounded = boundOutput(body, bodyKind === "diff" ? "head" : "tail");
  const open = input.open(key, bodyKind === "diff");
  const cut =
    bounded.shown < bounded.total
      ? `<p class="issue-feed-cut">${
          bodyKind === "diff"
            ? `First ${bounded.shown} of ${bounded.total} lines.`
            : `Last ${bounded.shown} of ${bounded.total} lines.`
        }${input.transcriptHref ? ` <a href="${esc(input.transcriptHref)}" target="_blank" rel="noopener">Open the full transcript</a> for the rest.` : " The full transcript has the rest."}</p>`
      : "";
  const label = bodyKind === "diff" ? "Diff preview" : kind.rest;
  const content =
    bodyKind === "text"
      ? `<p class="issue-feed-more">${esc(bounded.text)}</p>`
      : `<pre aria-label="${esc(label)}">${bodyKind === "diff" ? diffHtml(bounded.text) : esc(bounded.text)}</pre>`;
  const fold = feedFold({
    label: esc(label),
    detail: esc(lines(bounded.total)),
    // A closed fold carries no content, so a long log is only drawn once someone opens it.
    content: open ? `${content}${cut}` : "",
    open,
    toggle: esc(key),
  });
  return feedEntry({ icon, title, time, body: `${paragraph}${fold}`, kind: esc(entry.kind) });
}

/**
 * The Detailed view's bounded agent feed: the latest `TIMELINE_LIMIT` updates of the shown run,
 * oldest first, each with its icon, title and time. Command output, diffs and long updates open
 * in place, bounded; the full transcript link has everything else.
 */
export function transcriptPreview(input: TranscriptPreviewInput): string {
  const { run } = input;
  const link = input.transcriptHref
    ? `<a href="${esc(input.transcriptHref)}" target="_blank" rel="noopener">Open full transcript</a>`
    : "";
  const activity = run?.activity ?? [];
  const start = Math.max(0, activity.length - TIMELINE_LIMIT);
  const entries = activity
    .slice(start)
    .map((entry, index) => ({ entry, key: `transcript:${run!.id}:${start + index}` }));
  const count =
    activity.length > TIMELINE_LIMIT
      ? `<p class="issue-feed-meta">Latest ${TIMELINE_LIMIT} of ${activity.length} updates.</p>`
      : "";
  const disconnected = input.disconnected
    ? `<p class="issue-feed-meta" data-transcript-disconnected>Paws has had no recent report from this run, so the latest updates may be missing.</p>`
    : "";
  const list = entries.length
    ? `<div data-design-primitive><div class="issue-feed" role="feed" aria-label="Recent agent updates">${entries
        .map(({ entry, key }) => entryHtml(entry, key, input))
        .join("")}</div></div>`
    : `<p class="issue-feed-meta">${run ? "No agent updates yet." : "No agent run yet."}</p>`;
  return `<section class="issue-line-section issue-transcript" aria-labelledby="issue-transcript-heading"><div class="issue-section-heading"><h2 id="issue-transcript-heading">Agent transcript</h2>${link}</div>${disconnected}${count}${list}</section>`;
}

/** What the steer form says and holds for the item's current state. */
export interface SteerView {
  itemId: string;
  prompt: string;
  reason: string;
  placeholder: string;
}

const ENDED_ITEM_STATES: readonly ItemState[] = ["merged", "completed", "stopped"];

/**
 * The steer form, when the item's session takes a message (`messageItemId`). A decision has its
 * own form, and finished or stopped work keeps the Session section's box, so neither shows one.
 */
export function steerFor(input: {
  status: IssueStatusKind;
  item: ItemState;
  run: RunState | undefined;
  messageItemId: string | null | undefined;
  /** The agent is resolving merge conflicts. */
  conflict: boolean;
}): SteerView | null {
  const { messageItemId: itemId } = input;
  if (!itemId || input.run === undefined) return null;
  if (input.status === "done" || input.status === "stopped" || input.status === "decision")
    return null;
  if (ENDED_ITEM_STATES.includes(input.item)) return null;
  const view = { itemId, prompt: "Steer the agent", reason: "" };
  if (input.status === "paused")
    return {
      ...view,
      reason: "The agent will continue when you resume the item.",
      placeholder: "Optional instructions…",
    };
  if (input.status === "failed")
    return { ...view, placeholder: "Tell the agent how to fix the failure…" };
  if (input.conflict) return { ...view, placeholder: "Add guidance for resolving the conflict…" };
  if (input.item === "verifying")
    return {
      ...view,
      prompt: "Verifying the changes",
      reason: "Paws is checking the changes before merge.",
      placeholder: "Describe what needs to change…",
    };
  return { ...view, placeholder: "Add guidance or change the next step…" };
}

/**
 * The steer form above the transcript. It posts to the session message route through the page's
 * session-message submit handler, so it reaches the agent as a reply in its session would.
 */
export function steerForm(view: SteerView | null): string {
  if (!view) return "";
  const id = esc(view.itemId);
  const draft = sessionMessageDraft(view.itemId);
  const sending = sessionMessageSending(view.itemId);
  const reason = view.reason
    ? `<p class="issue-steer-reason" id="issue-steer-reason">${esc(view.reason)}</p>`
    : "";
  return `<div data-design-primitive><form class="issue-steer" id="issue-steer" data-session-message="${id}" data-steer><label class="issue-steer-prompt" for="issue-steer-message">${esc(view.prompt)}</label>${reason}<div class="issue-steer-box"><textarea id="issue-steer-message" name="message" rows="2" maxlength="10000" placeholder="${esc(view.placeholder)}"${reason ? ' aria-describedby="issue-steer-reason"' : ""}${sending ? " disabled" : ""}>${esc(draft)}</textarea><button class="issue-steer-send" type="submit" name="send" value="message" data-steer-send${sending || !draft.trim() ? " disabled" : ""}>Send</button></div><small class="issue-steer-notice" role="status">${esc(sessionMessageStatus(view.itemId))}</small></form></div>`;
}
