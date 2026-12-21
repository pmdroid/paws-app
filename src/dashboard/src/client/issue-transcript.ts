import type { ActivityKind, ItemState, RunState, StatusActivity, StatusRun } from "../contract";
import { sectionToggle } from "./closeout";
import { clock24, esc } from "./format";
import { transcriptHeading } from "./issue-layout";

/** The most agent updates the issue page shows; the full transcript keeps the rest. */
export const TIMELINE_LIMIT = 20;
/** The most lines and characters of one entry's output shown once it is expanded. */
export const OUTPUT_LINES = 40;
export const OUTPUT_CHARS = 4000;
/** A one-line summary is cut here; the rest is behind the entry's toggle. */
const SUMMARY_CHARS = 240;

const KIND_LABEL: Record<ActivityKind, string> = {
  thought: "Agent",
  action: "Action",
  tool: "Tool",
  elicitation: "Question",
  system: "Paws",
  ok: "Result",
  err: "Error",
  prompt: "Reply",
};

/**
 * Whether people can send guidance to the run from this page. Paws has no dashboard write path for
 * a session message yet (PAS-4176 and PAS-4169 own it), so a live run is read-only here.
 */
export type Steering =
  | { kind: "none" }
  | { kind: "ended" }
  | { kind: "unavailable"; linearSession: boolean };

const ENDED_ITEM_STATES: readonly ItemState[] = ["merged", "completed", "stopped", "needs_human"];

/** No run has nothing to steer, an ended run can't take guidance, and a live one is read-only here. */
export function steeringFor(
  item: ItemState,
  run: RunState | undefined,
  linearSession: boolean,
): Steering {
  if (run === undefined) return { kind: "none" };
  if (ENDED_ITEM_STATES.includes(item) || run === "done" || run === "stopped")
    return { kind: "ended" };
  return { kind: "unavailable", linearSession };
}

export interface TranscriptPreviewInput {
  run: StatusRun | undefined;
  steering: Steering;
  /** Paws has had no recent report from the run, so the latest updates may be missing. */
  disconnected: boolean;
  transcriptHref: string | null;
  /** Whether a toggle key is expanded; kept outside the markup so a refresh keeps it. */
  open: (key: string) => boolean;
  /** Text as people read it (internal path ids shortened). */
  plain: (text: string) => string;
  /** The issue page's full transcript mode: every update the resource serves, not the latest few. */
  full?: boolean;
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
      return `<span class="issue-transcript-diff-line" data-diff="${kind}">${esc(line)}</span>`;
    })
    .join("\n");
}

function entryHtml(
  entry: StatusActivity,
  key: string,
  input: Pick<TranscriptPreviewInput, "open" | "plain" | "transcriptHref">,
): string {
  const text = input.plain(entry.text);
  const { summary, body } = splitEntry(text);
  const kind = body ? entryBodyKind(entry, body) : "text";
  const time = Number.isNaN(Date.parse(entry.at))
    ? ""
    : `<time datetime="${esc(entry.at)}" title="${esc(entry.at)}">${esc(clock24(entry.at))}</time>`;
  const head = `<div class="issue-transcript-head">${time}<span class="issue-transcript-kind" data-kind="${esc(entry.kind)}">${esc(KIND_LABEL[entry.kind] ?? entry.kind)}</span><span class="issue-transcript-summary${kind === "text" ? "" : " mono"}">${esc(summary)}</span></div>`;
  if (!body) return `<li class="issue-transcript-entry">${head}</li>`;
  const bounded = boundOutput(body, kind === "diff" ? "head" : "tail");
  const open = input.open(key);
  const label =
    kind === "diff" ? "Diff preview" : kind === "output" ? "Command output" : "Full update";
  const toggle = sectionToggle(
    key,
    open,
    `<b>${open ? "Hide" : "Show"} ${label.toLowerCase()}</b>`,
    ` ${bounded.total} ${bounded.total === 1 ? "line" : "lines"}`,
  ).replace('class="chk section-toggle', 'class="chk section-toggle issue-transcript-toggle');
  const cut =
    bounded.shown < bounded.total
      ? `<p class="issue-transcript-cut">${
          kind === "diff"
            ? `First ${bounded.shown} of ${bounded.total} lines.`
            : `Last ${bounded.shown} of ${bounded.total} lines.`
        }${input.transcriptHref ? ` <a href="${esc(input.transcriptHref)}" target="_blank" rel="noopener">Open the full transcript</a> for the rest.` : " The full transcript has the rest."}</p>`
      : "";
  const shown =
    kind === "text"
      ? `<p class="issue-transcript-text">${esc(bounded.text)}</p>`
      : `<pre class="issue-transcript-output" aria-label="${esc(label)}">${kind === "diff" ? diffHtml(bounded.text) : esc(bounded.text)}</pre>`;
  return `<li class="issue-transcript-entry">${head}${toggle}${open ? `<div class="issue-transcript-body">${shown}${cut}</div>` : ""}</li>`;
}

function steeringHtml(steering: Steering): string {
  if (steering.kind === "none") return "";
  const text =
    steering.kind === "ended"
      ? "This run has ended, so it can't take guidance."
      : `Sending guidance from this page isn't available yet.${steering.linearSession ? " Reply in its Linear session to guide the agent." : ""}`;
  return `<div class="issue-transcript-steering" role="note" aria-label="Guide the agent" data-steering="${steering.kind}"><strong>Guide the agent</strong><p>${esc(text)}</p></div>`;
}

/**
 * The Detailed view's bounded agent timeline: the latest `TIMELINE_LIMIT` updates of the shown
 * run, newest first, each with its time, kind and one-line summary. Command output, diffs and long
 * updates open in place, bounded; the full transcript link has everything else.
 */
export function transcriptPreview(input: TranscriptPreviewInput): string {
  const { run } = input;
  const activity = run?.activity ?? [];
  const start = input.full ? 0 : Math.max(0, activity.length - TIMELINE_LIMIT);
  const entries = activity
    .slice(start)
    .map((entry, index) => ({ entry, key: `transcript:${run!.id}:${start + index}` }))
    .reverse();
  const count =
    activity.length > TIMELINE_LIMIT && !input.full
      ? `<p class="issue-transcript-meta">Latest ${TIMELINE_LIMIT} of ${activity.length} updates, newest first.</p>`
      : activity.length
        ? `<p class="issue-transcript-meta">Newest first.</p>`
        : "";
  const disconnected = input.disconnected
    ? `<p class="issue-transcript-meta" data-transcript-disconnected>Paws has had no recent report from this run, so the latest updates may be missing.</p>`
    : "";
  const list = entries.length
    ? `<ol class="issue-transcript-list" aria-label="Recent agent updates">${entries
        .map(({ entry, key }) => entryHtml(entry, key, input))
        .join("")}</ol>`
    : `<p class="issue-transcript-empty">${run ? "No agent updates yet." : "No agent run yet."}</p>`;
  return `<section class="issue-line-section issue-transcript" aria-labelledby="issue-transcript-heading">${transcriptHeading({ full: input.full, run: run !== undefined, transcriptHref: input.transcriptHref })}${steeringHtml(input.steering)}${disconnected}${count}${list}</section>`;
}
