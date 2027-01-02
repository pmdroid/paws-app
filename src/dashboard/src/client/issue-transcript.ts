import { matchesReviewer, reviewNotice } from "./agent-mark";
import { pastAgentName } from "./agents";
import { ArrowUp, ChevronDown, SlidersHorizontal, LoaderCircle } from "lucide-react";
import { issueIcon } from "./issue-icons";
import type {
  ItemState,
  RunState,
  StatusActivity,
  StatusSessionTimeline,
  StatusRun,
  TranscriptEntry,
} from "../contract";
import { clock24, esc, decisionNote } from "./format";
import { feedDiff, feedEntry, feedFold, feedKind } from "./issue-feed";
import {
  ensureSessionMessageTarget,
  sessionMessageDraft,
  sessionMessageSending,
  sessionMessageStatus,
} from "./session-message";
import {
  transcriptGroups,
  conversationFilters,
  activityGroup,
  type TranscriptGroup,
} from "./transcript-filter";

export const TIMELINE_LIMIT = 20;
export const OUTPUT_LINES = 40;
export const OUTPUT_CHARS = 4000;
const SUMMARY_CHARS = 240;

type ChatActivity = StatusActivity & { pawsUpdate?: boolean };

export interface TranscriptPreviewInput {
  run: StatusRun | undefined;
  /* Why: Paws has had no recent report from the run, so the latest updates may be missing. */
  disconnected: boolean;
  transcriptHref: string | null;
  /* Why: Whether a fold is open; kept outside the markup so a refresh keeps it. `fallback` is the fold's default: diffs start open, output and long updates closed. */
  open: (key: string, fallback: boolean) => boolean;
  plain: (text: string) => string;
  earlier?: number;
  questions?: string;
  questionsOnIssue?: boolean;
  working?: boolean;
  setup?: string;
  setupAt?: number;
  checks?: string;
  session?: StatusSessionTimeline;
  transcript?: readonly TranscriptEntry[];
  filters: readonly TranscriptGroup[];
}

const DIFF_LINE = /^(?:diff --git |@@ -\d|--- (?:a\/|\/dev\/null)|\+\+\+ (?:b\/|\/dev\/null))/m;

export function entryBodyKind(entry: StatusActivity, body: string): "diff" | "output" | "text" {
  if (DIFF_LINE.test(body) || DIFF_LINE.test(entry.text)) return "diff";
  return entry.kind === "tool" || entry.kind === "err" || entry.kind === "action"
    ? "output"
    : "text";
}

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

/* Invariant: At most `OUTPUT_LINES` lines and `OUTPUT_CHARS` characters: a diff keeps its start, command output keeps its end, where errors usually are. */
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

const lines = (count: number) => `${count} ${count === 1 ? "line" : "lines"}`;

function entryHtml(
  entry: ChatActivity,
  key: string,
  input: Pick<TranscriptPreviewInput, "open" | "plain" | "transcriptHref" | "run">,
): string {
  const text = input.plain(entry.text);
  const { summary, body } = splitEntry(text);
  const kind = feedKind(entry.kind);
  const bodyKind = body ? entryBodyKind(entry, body) : "text";
  const time = Number.isNaN(Date.parse(entry.at))
    ? ""
    : `<time datetime="${esc(entry.at)}" title="${esc(entry.at)}">${esc(clock24(entry.at))}</time>`;
  if (!body && key.startsWith("session:") && entry.kind === "thought") {
    const note = decisionNote(entry.text);
    if (note)
      return feedEntry({
        icon: "note",
        title: "Note",
        time,
        body: `<p class="issue-feed-text">${note}</p>`,
        kind: entry.kind,
      });
  }
  const title = esc(
    entry.kind === "thought" && input.run?.agent
      ? pastAgentName(input.run.agent)
      : (kind.title ?? summary),
  );
  const formatted = esc(summary).replace(/`([^`\n]+)`/g, "<code>$1</code>");
  const paragraph = kind.title && summary ? `<p class="issue-feed-text">${formatted}</p>` : "";
  const icon = bodyKind === "diff" ? "edit" : kind.icon;
  const renderEntry = (content: string) => {
    if (entry.pawsUpdate && entry.kind === "thought") {
      const review = reviewNotice(summary);
      const notice = review ? `<span title="${esc(summary)}">${review}</span>` : formatted;
      return `<article class="issue-feed-entry issue-paws-update" data-feed-kind="paws" tabindex="-1"><b><span>Paws</span></b><div>${notice}</div>${time}${content}</article>`;
    }
    return feedEntry({
      icon,
      title,
      time,
      body: paragraph + content,
      kind: esc(entry.kind),
      agent: input.run?.agent,
    });
  };
  if (!body) return renderEntry("");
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
      : `<pre aria-label="${esc(label)}">${bodyKind === "diff" ? feedDiff(bounded.text) : esc(bounded.text)}</pre>`;
  const fold = feedFold({
    label: esc(label),
    detail: esc(lines(bounded.total)),
    // Why: A closed fold carries no content, so a long log is only drawn once someone opens it.
    content: open ? `${content}${cut}` : "",
    open,
    toggle: esc(key),
  });
  return renderEntry(fold);
}

function filterLabel(filters: readonly TranscriptGroup[], count: number): string {
  if (filters.length === count) return "All activity";
  if (filters.length === 1)
    return filters[0] === "messages" ? "Agent only" : transcriptGroups[filters[0]!];
  if (
    filters.length === conversationFilters.length &&
    conversationFilters.every((key) => filters.includes(key))
  )
    return "Conversation";
  if (filters.length === 2 && filters.includes("messages") && filters.includes("replies"))
    return "Messages";
  return `${filters.length} types`;
}

function filterControls(input: TranscriptPreviewInput): string {
  if (!input.run && !input.session?.activities.length) return "";
  const { filters } = input;
  const groups = Object.keys(transcriptGroups) as TranscriptGroup[];
  const label = filterLabel(filters, groups.length);
  const options = groups
    .map(
      (group) =>
        `<label><input type="checkbox" id="transcript-${group}" data-transcript-group="${group}"${filters.includes(group) ? " checked" : ""}>${transcriptGroups[group]}</label>`,
    )
    .join("");
  return `<div data-design-primitive><div class="issue-feed-filter">
    <button type="button" id="transcript-filter" aria-label="Filter transcript" aria-expanded="false" aria-controls="transcript-options">${issueIcon(SlidersHorizontal)}${label}${issueIcon(ChevronDown)}</button>
    <div id="transcript-options" role="group" aria-label="Show in transcript" hidden><b>Show in transcript</b>${options}
      <div><button type="button" id="transcript-agent" data-action="transcript-filter" data-group="agent">Agent only</button><button type="button" id="transcript-reset" data-action="transcript-filter" data-group="reset">Conversation</button><button type="button" id="transcript-all" data-action="transcript-filter" data-group="all">Show all</button></div>
    </div>
  </div></div>`;
}

type ChatEntry = { entry: ChatActivity; key: string; author?: string };

/* Why: Paws stamps a post itself, not with the time of the agent's own line. The same text further apart is another call. */
const MIRROR_MS = 60_000;

/* Invariant: One post stands for at most one call, the nearest in time, so a repeated command keeps its other calls. */
function mirroredCalls(
  posts: readonly { at: string; text: string }[],
  transcript: readonly StatusActivity[],
): Set<StatusActivity> {
  const calls = Map.groupBy(
    transcript.filter((entry) => entry.kind === "tool"),
    (entry) => entry.text.trim(),
  );
  const mirrored = new Set<StatusActivity>();
  for (const post of posts) {
    const apart = (entry: StatusActivity) => Math.abs(Date.parse(entry.at) - Date.parse(post.at));
    const [nearest] = (calls.get(post.text.trim()) ?? [])
      .filter((entry) => !mirrored.has(entry) && apart(entry) <= MIRROR_MS)
      .sort((a, b) => apart(a) - apart(b));
    if (nearest) mirrored.add(nearest);
  }
  return mirrored;
}

function transcriptEntries(
  transcript: readonly TranscriptEntry[],
  runId: string,
  said: Set<string>,
  mirrored: Set<StatusActivity>,
): ChatEntry[] {
  return transcript.flatMap((entry, index) =>
    entry.kind === "elicitation" ||
    (entry.kind === "tool" ? mirrored.has(entry) : said.has(entry.text.trim()))
      ? []
      : [
          {
            entry:
              entry.kind === "system" && !entry.turnEnded
                ? { ...entry, kind: "thought" as const }
                : entry,
            key: `run-transcript:${runId}:${index}`,
          },
        ],
  );
}

function conversation({
  run,
  session,
  questions,
  transcript = [],
}: TranscriptPreviewInput): ChatEntry[] {
  const activity = run?.activity ?? [];
  const notices = new Set(
    session?.activities
      .filter((post) => post.pawsUpdate)
      .map((post) => post.at + "\n" + post.body.trim()),
  );
  // Why: Deduplication can retain the copy without the runner’s attribution.
  const progress = new Set(
    transcript.filter((entry) => entry.pawsUpdate).map((entry) => entry.text.trim()),
  );
  const runnerNotice = (text: string) =>
    progress.has(text.trim()) || (!!run?.reviewer && matchesReviewer(text.trim(), run.reviewer));
  const known = new Set(activity.map((entry) => entry.at + "\n" + entry.text.trim()));
  const repeats = (post: StatusSessionTimeline["activities"][number]) =>
    known.has(post.at + "\n" + post.body.trim());
  const said = new Set([
    ...activity.map((entry) => entry.text.trim()),
    ...(session?.activities ?? []).map((post) => post.body.trim()),
  ]);
  const calls = [
    ...activity.filter((entry) => entry.kind === "tool" || entry.kind === "action"),
    ...(session?.activities ?? [])
      .filter((post) => post.kind === "action" && !post.personMessage && !repeats(post))
      .map((post) => ({ at: post.at, text: post.body })),
  ];
  const entries: ChatEntry[] = [
    ...activity.map((entry, index) => ({
      entry:
        notices.has(entry.at + "\n" + entry.text.trim()) ||
        (entry.kind === "thought" && runnerNotice(entry.text))
          ? { ...entry, pawsUpdate: true }
          : entry,
      key: `transcript:${run!.id}:${index}`,
    })),
    ...transcriptEntries(transcript, run?.id ?? "", said, mirroredCalls(calls, transcript)),
  ];
  if (!session) return entries.sort((a, b) => Date.parse(a.entry.at) - Date.parse(b.entry.at));
  for (const [i, post] of session.activities.entries()) {
    if (repeats(post)) continue;
    const { message } = post;
    const kind = post.personMessage
      ? "prompt"
      : post.kind === "error"
        ? "err"
        : post.kind === "action"
          ? "action"
          : "thought";
    entries.push({
      entry: {
        at: post.at,
        kind,
        text: message?.text ?? post.body,
        pawsUpdate:
          post.pawsUpdate ||
          (post.kind === "thought" && !post.personMessage && runnerNotice(post.body)),
      },
      key: `session:${post.at}:${i}`,
      ...(post.personMessage
        ? {
            author: message ? `${message.name}${message.queued ? " · Queued" : ""}` : "Message",
          }
        : {}),
    });
  }
  for (const q of session.questions) {
    if ((q.status === "open" || q.status === "queued") && questions) continue;
    const text = q.status === "cancelled" ? `Withdrawn · ${q.body}` : q.body;
    if (!known.has(q.askedAt + "\n" + text.trim()))
      entries.push({
        key: "question:" + q.id,
        entry: { kind: "elicitation", at: q.askedAt, text },
      });
    if (q.status === "answered" && q.answer)
      entries.push({
        key: "reply:" + q.id,
        author: q.answeredByName || "Reply",
        entry: { kind: "prompt", at: q.answeredAt ?? q.askedAt, text: q.answer },
      });
  }
  return entries.sort((a, b) => Date.parse(a.entry.at) - Date.parse(b.entry.at));
}

function renderChatEntry({ entry, key, author }: ChatEntry, input: TranscriptPreviewInput): string {
  if (!author) return entryHtml(entry, key, input);
  const time = Number.isFinite(Date.parse(entry.at))
    ? `<time datetime="${esc(entry.at)}">${esc(clock24(entry.at))}</time>`
    : "";
  return feedEntry({
    icon: "note",
    kind: "prompt",
    time,
    title: esc(author),
    body: `<p class="issue-feed-text">${esc(input.plain(entry.text))}</p>`,
  });
}

export function transcriptPreview(input: TranscriptPreviewInput): string {
  const { run } = input;
  const activity = conversation(input);
  const matches = activity.filter(({ entry }) =>
    input.filters.includes(
      entry.pawsUpdate
        ? "paws"
        : DIFF_LINE.test(entry.text)
          ? "changes"
          : activityGroup[entry.kind],
    ),
  );
  const limit = TIMELINE_LIMIT + (input.earlier ?? 0);
  const entries = matches.slice(-limit);
  const more =
    input.earlier === undefined
      ? ""
      : '<button type="button" class="issue-text-action" data-earlier-updates>Show earlier updates</button>';
  const count =
    matches.length > limit
      ? `<p class="issue-feed-meta">Latest ${limit} of ${matches.length} updates. ${more}</p>`
      : "";
  const disconnected = input.disconnected
    ? `<p class="issue-feed-meta" data-transcript-disconnected>Paws has had no recent report from this run, so the latest updates may be missing.</p>`
    : "";
  const working =
    input.working && run && !input.questions
      ? `<div class="issue-chat-working" role="status">${issueIcon(LoaderCircle)}${esc(pastAgentName(run.agent))} is working…</div>`
      : "";
  const rows = entries.map((row) => renderChatEntry(row, input));
  const { setupAt, setup = "" } = input;
  const next = setupAt ? entries.findIndex(({ entry }) => Date.parse(entry.at) > setupAt) : -1;
  if (setup && next >= 0)
    rows.splice(next, 0, `<article class="issue-check-update">${setup}</article>`);
  const list = rows.length
    ? `<div data-design-primitive><div class="issue-feed" role="feed" aria-label="Recent agent updates">${rows.join("")}</div></div>`
    : input.questions && !input.questionsOnIssue
      ? ""
      : `<p class="issue-feed-meta">${activity.length ? "No updates match this filter." : run ? "No agent updates yet." : "No agent run yet."}</p>`;
  const filters = filterControls(input);
  return `<section class="issue-line-section issue-transcript" aria-label="Agent transcript">${filters ? `<div class="issue-feed-toolbar">${filters}</div>` : ""}<div class="issue-chat" data-chat="${esc(run?.id ?? "")}">${disconnected}${count}${list}${next < 0 ? setup : ""}${input.questionsOnIssue ? "" : (input.questions ?? "")}${working}${input.checks ?? ""}</div></section>`;
}

export interface SteerView {
  itemId: string;
  prompt: string;
  reason: string;
  placeholder: string;
}

const ENDED_ITEM_STATES: readonly ItemState[] = ["merged", "completed", "stopped"];

export function steerFor(input: {
  paused: boolean;
  failed: boolean;
  item: ItemState;
  run: RunState | undefined;
  messageItemId: string | null | undefined;
  conflict: boolean;
  inline?: boolean;
}): SteerView | null {
  const { messageItemId: itemId } = input;
  if (!itemId || input.run === undefined) return null;
  if (ENDED_ITEM_STATES.includes(input.item)) return null;
  const view = { itemId, prompt: "Steer the agent", reason: "" };
  if (input.paused)
    return {
      ...view,
      reason: "The agent will continue when you resume the item.",
      placeholder: "Optional instructions…",
    };
  if (input.failed) return { ...view, placeholder: "Tell the agent how to fix the failure…" };
  if (input.conflict) return { ...view, placeholder: "Add guidance for resolving the conflict…" };
  if (input.item === "verifying")
    return {
      ...view,
      prompt: "Verifying the changes",
      reason: "Paws is checking the changes before merge.",
      placeholder: "Describe what needs to change…",
    };
  return {
    ...view,
    placeholder: input.inline ? "Message agent…" : "Add guidance or change the next step…",
  };
}

/* Why: The steer form posts to the session message route through the page's session-message submit handler, so it reaches the agent as a reply in its session would. */
export function steerForm(view: SteerView | null): string {
  if (!view) return "";
  ensureSessionMessageTarget(view.itemId);
  const id = esc(view.itemId);
  const draft = sessionMessageDraft(view.itemId);
  const sending = sessionMessageSending(view.itemId);
  const reason = view.reason
    ? `<p class="issue-steer-reason" id="issue-steer-reason">${esc(view.reason)}</p>`
    : "";
  return `<div data-design-primitive><form class="issue-steer" id="issue-steer" data-session-message="${id}" data-steer><label class="issue-steer-prompt" for="issue-steer-message">${esc(view.prompt)}</label>${reason}<div class="issue-steer-box"><textarea id="issue-steer-message" name="message" rows="1" maxlength="10000" placeholder="${esc(view.placeholder)}"${reason ? ' aria-describedby="issue-steer-reason"' : ""}${sending ? " disabled" : ""}>${esc(draft)}</textarea><button class="issue-steer-send" type="submit" name="send" value="message" aria-label="Send message" data-steer-send${sending || !draft.trim() ? " disabled" : ""}>${issueIcon(ArrowUp)}</button></div>${draft ? `<button class="btn" type="button" data-discard-session-message="${id}">Discard draft</button>` : ""}<small class="issue-steer-notice" role="status">${esc(sessionMessageStatus(view.itemId))}</small></form></div>`;
}
