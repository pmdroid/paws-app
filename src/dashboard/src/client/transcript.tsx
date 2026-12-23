import { journalCaught } from "../journal";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { ACTIVITY_KINDS, type StatusActivity, type TranscriptEntry } from "../contract";
import { initializeAppearance } from "./appearance";
import { ansiToHtml } from "./ansi";
import { Button } from "./ui/button";
import { focusFilterOnSlash, typing } from "./shortcuts";
import { FilterField, FilterTab, KeyboardFooter, StatusGlyph, Toolbar } from "./ui/design";
import { feedDiff, feedIcon, feedKind, type FeedKind } from "./issue-feed";
import { clock24 } from "./format";
import { dashboardPath } from "../../../dashboard-links";

const POLL_MS = 3000;
const BOTTOM_SLACK = 48;

type Load =
  | { state: "loading" }
  | { state: "ready"; entries: TranscriptEntry[] }
  | { state: "failed"; message: string; entries: TranscriptEntry[] | null };

const KIND_LABEL: Record<StatusActivity["kind"], string> = {
  thought: "Thought",
  action: "Action",
  tool: "Tool",
  elicitation: "Question",
  system: "Agent",
  ok: "Result",
  err: "Error",
  prompt: "Handoff",
};

/** The word a transcript line shows for its kind. */
export function entryKind(entry: StatusActivity): string {
  return entry.kind === "system" && entry.text.startsWith("Agent turn ended")
    ? "Turn"
    : KIND_LABEL[entry.kind];
}

const FILTERS = [
  { id: "all", label: "All" },
  { id: "messages", label: "Messages" },
  { id: "tools", label: "Tools" },
  { id: "errors", label: "Errors" },
] as const;

export interface TranscriptFilter {
  kind: (typeof FILTERS)[number]["id"];
  query: string;
}

const NO_FILTER: TranscriptFilter = { kind: "all", query: "" };

function filtering(filter: TranscriptFilter): boolean {
  return filter.kind !== "all" || filter.query.trim() !== "";
}

export function matchesFilter(entry: StatusActivity, { kind, query }: TranscriptFilter): boolean {
  const group =
    entry.kind === "err"
      ? "errors"
      : entry.kind === "tool" || entry.kind === "action"
        ? "tools"
        : "messages";
  return (
    (kind === "all" || kind === group) &&
    `${entryKind(entry)} ${entry.text}`.toLowerCase().includes(query.trim().toLowerCase())
  );
}

function counted(count: number, noun: string): string {
  return `${count} ${count === 1 ? noun : `${noun}s`}`;
}

export function transcriptRunId(pathname: string): string | null {
  const match = /\/runs\/([A-Za-z0-9_-]{1,128})\/transcript\/?$/.exec(pathname);
  return match?.[1] ?? null;
}

export function parseTranscript(body: unknown): TranscriptEntry[] | null {
  if (!Array.isArray(body)) return null;
  const entries: TranscriptEntry[] = [];
  for (const entry of body) {
    if (
      !entry ||
      typeof entry.at !== "string" ||
      !ACTIVITY_KINDS.includes(entry.kind) ||
      typeof entry.text !== "string" ||
      !Number.isInteger(entry.session) ||
      entry.session < 1
    )
      return null;
    entries.push({ at: entry.at, kind: entry.kind, text: entry.text, session: entry.session });
  }
  return entries;
}

interface TranscriptSession {
  session: number;
  entries: TranscriptEntry[];
}

function transcriptSessions(entries: TranscriptEntry[]): TranscriptSession[] {
  const sessions: TranscriptSession[] = [];
  for (const entry of entries) {
    const last = sessions.at(-1);
    if (last?.session === entry.session) last.entries.push(entry);
    else sessions.push({ session: entry.session, entries: [entry] });
  }
  return sessions;
}

async function fetchTranscript(runId: string): Promise<TranscriptEntry[]> {
  const response = await fetch(`/api/runs/transcript?run=${encodeURIComponent(runId)}`, {
    headers: { Accept: "application/json" },
    cache: "no-store",
  });
  if (response.status === 401) throw new Error("Sign in to Paws to read this transcript.");
  if (response.status === 404 || response.status === 403)
    throw new Error("This run has no transcript you can read.");
  if (!response.ok) throw new Error(`Paws responded ${response.status}. Retrying.`);
  const entries = parseTranscript(await response.json());
  if (!entries) throw new Error("Paws sent a transcript this page cannot read. Retrying.");
  return entries;
}

function atBottom(): boolean {
  const page = document.documentElement;
  return window.innerHeight + window.scrollY >= page.scrollHeight - BOTTOM_SLACK;
}

function scrollToBottom(smooth: boolean): void {
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  window.scrollTo({
    top: document.documentElement.scrollHeight,
    behavior: smooth && !reduced ? "smooth" : "instant",
  });
}

const DIFF = /^(?:diff --git |@@ -\d|--- (?:a\/|\/dev\/null)|\+\+\+ (?:b\/|\/dev\/null))/m;

/** How a transcript line reads in the feed. Here agent messages arrive as `system` lines. */
export function transcriptFeedKind(entry: StatusActivity): FeedKind & { diff: boolean } {
  const turn = entry.kind === "system" && entry.text.startsWith("Agent turn ended");
  const kind = turn
    ? { icon: "running" as const, title: null, rest: "Details" }
    : feedKind(entry.kind, true);
  const diff = DIFF.test(entry.text);
  return {
    ...kind,
    icon: diff ? "edit" : kind.icon,
    rest: diff ? "Diff preview" : kind.rest,
    diff,
  };
}

/** `open` starts a fold open; diffs always start open. */
function Entry({ entry, open = false }: { entry: StatusActivity; open?: boolean }) {
  const kind = transcriptFeedKind(entry);
  const split = entry.text.indexOf("\n");
  const title = kind.title === null ? (split < 0 ? entry.text : entry.text.slice(0, split)) : null;
  const body = title === null ? entry.text : split < 0 ? "" : entry.text.slice(split + 1);
  const count = body ? body.split("\n").length : 0;
  return (
    <article className="issue-feed-entry" data-feed-kind={entry.kind} tabIndex={-1}>
      <span dangerouslySetInnerHTML={{ __html: feedIcon(kind.icon) }} />
      <div className="issue-feed-head">
        {title === null ? (
          <b>{kind.title}</b>
        ) : (
          <b dangerouslySetInnerHTML={{ __html: ansiToHtml(title) }} />
        )}
        <time dateTime={entry.at} title={entry.at}>
          {clock24(entry.at)}
        </time>
      </div>
      {body && title === null && (
        <p className="issue-feed-text" dangerouslySetInnerHTML={{ __html: ansiToHtml(body) }} />
      )}
      {body && title !== null && (
        <details className="issue-feed-fold" open={kind.diff || open || undefined}>
          <summary>
            <span className="issue-feed-label">{kind.rest}</span>
            <small className="issue-feed-detail">{counted(count, "line")}</small>
          </summary>
          <pre
            aria-label={kind.rest}
            dangerouslySetInnerHTML={{ __html: kind.diff ? feedDiff(body) : ansiToHtml(body) }}
          />
        </details>
      )}
    </article>
  );
}

/** Whether a line has command output, a failure log or a result behind a fold that isn't a diff. */
function outputFold(entry: StatusActivity): boolean {
  const kind = transcriptFeedKind(entry);
  const split = entry.text.indexOf("\n");
  return kind.title === null && !kind.diff && split >= 0 && entry.text.slice(split + 1) !== "";
}

function Session({
  session,
  latest,
  openOutput,
}: {
  session: TranscriptSession;
  latest: boolean;
  openOutput: boolean;
}) {
  const at = session.entries[0]!.at;
  // As in the full view of the mockup, the latest session's last output starts open.
  const last = latest ? session.entries.findLastIndex(outputFold) : -1;
  return (
    <section aria-label={`Session ${session.session}`}>
      <div className="ds-group">
        <h2>
          Session {session.session}
          {Number.isNaN(Date.parse(at)) ? "" : `, started ${clock24(at)}`}
        </h2>
        <span className="ds-count">{counted(session.entries.length, "line")}</span>
      </div>
      <div
        role={latest ? "log" : undefined}
        aria-label={latest ? "Agent transcript" : `Session ${session.session} transcript`}
        className="issue-feed transcript-feed"
      >
        {session.entries.map((entry, index) => (
          <Entry key={index} entry={entry} open={openOutput || index === last} />
        ))}
      </div>
    </section>
  );
}

export function TranscriptSessions({
  entries,
  filter = NO_FILTER,
  openOutput = false,
}: {
  entries: TranscriptEntry[];
  filter?: TranscriptFilter;
  openOutput?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const filtered = filtering(filter);
  const last = entries.at(-1)?.session;
  const sessions = transcriptSessions(
    filtered ? entries.filter((entry) => matchesFilter(entry, filter)) : entries,
  );
  if (sessions.length === 0) return <Notice>No lines match this filter.</Notice>;
  const earlier = sessions.filter((session) => session.session !== last);
  return (
    <>
      {!filtered && earlier.length > 0 && (
        <button
          type="button"
          className="transcript-earlier"
          aria-expanded={expanded}
          onClick={() => setExpanded((open) => !open)}
        >
          Earlier sessions ({earlier.length})
        </button>
      )}
      {sessions.map(
        (session) =>
          (expanded || filtered || session.session === last) && (
            <Session
              key={session.session}
              session={session}
              latest={session.session === last}
              openOutput={openOutput}
            />
          ),
      )}
    </>
  );
}

function Notice({ children }: { children: ReactNode }) {
  return <p className="transcript-note">{children}</p>;
}

function TranscriptPage({ runId }: { runId: string | null }) {
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [away, setAway] = useState(false);
  const [seen, setSeen] = useState(0);
  const [filter, setFilter] = useState(NO_FILTER);
  const [openOutput, setOpenOutput] = useState(false);
  const stick = useRef(true);
  const jumping = useRef(false);
  const count = useRef(0);
  const jump = useRef(() => {});
  const entries =
    load.state === "ready" ? load.entries : load.state === "failed" ? load.entries : null;
  count.current = entries?.length ?? 0;

  useEffect(() => {
    if (!runId) return;
    let stopped = false;
    let timer = 0;
    let last = "";
    const poll = async () => {
      if (!document.hidden) {
        try {
          const next = await fetchTranscript(runId);
          const key = JSON.stringify(next);
          const same = key === last;
          last = key;
          if (!stopped)
            setLoad((current) =>
              same && current.state === "ready" ? current : { state: "ready", entries: next },
            );
        } catch (caught) {
          journalCaught(caught, "transcript.TranscriptPage.fetchTranscript", null);
          if (!stopped)
            setLoad((current) => ({
              state: "failed",
              message: caught instanceof Error ? caught.message : "Could not load the transcript.",
              entries:
                current.state === "ready"
                  ? current.entries
                  : current.state === "failed"
                    ? current.entries
                    : null,
            }));
        }
      }
      if (!stopped) timer = window.setTimeout(() => void poll(), POLL_MS);
    };
    void poll();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [runId]);

  useEffect(() => {
    history.scrollRestoration = "manual";
    const onScroll = () => {
      const bottom = atBottom();
      if (jumping.current) {
        if (bottom) jumping.current = false;
        return;
      }
      if (bottom === stick.current) return;
      stick.current = bottom;
      setAway(!bottom);
      if (!bottom) setSeen(count.current);
    };
    const interrupt = () => {
      jumping.current = false;
    };
    const onKey = (event: KeyboardEvent) => {
      interrupt();
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      if (typing(event.target)) return;
      if (event.key === "o") setOpenOutput((open) => !open);
      if (event.key === "l") jump.current();
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("wheel", interrupt, { passive: true });
    window.addEventListener("touchstart", interrupt, { passive: true });
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("wheel", interrupt);
      window.removeEventListener("touchstart", interrupt);
      window.removeEventListener("keydown", onKey);
    };
  }, []);

  useLayoutEffect(() => {
    if (stick.current) scrollToBottom(false);
  }, [entries]);

  jump.current = () => {
    stick.current = true;
    jumping.current = true;
    setAway(false);
    scrollToBottom(true);
  };

  const fresh = Math.max(0, (entries?.length ?? 0) - seen);
  const sessionCount = entries?.at(-1)?.session ?? 0;
  const outputs = entries?.filter(outputFold).length ?? 0;

  return (
    <div className="transcript-page">
      <Toolbar
        title="Agent transcript"
        summary={
          runId && (
            <div className="transcript-facts">
              {load.state !== "loading" && (
                <span role="status">
                  {load.state === "ready" ? (
                    <StatusGlyph state="running" label="Live" />
                  ) : (
                    <StatusGlyph state="awaiting_input" label="Reconnecting" />
                  )}
                </span>
              )}
              <span className="transcript-run" title={runId}>
                {runId}
              </span>
              {sessionCount > 0 && <span>{counted(sessionCount, "session")}</span>}
              {entries && <span>{counted(entries.length, "line")}</span>}
            </div>
          )
        }
        tabs={
          entries?.length
            ? FILTERS.map(({ id, label }) => (
                <FilterTab
                  key={id}
                  label={label}
                  count={
                    entries.filter((entry) => matchesFilter(entry, { kind: id, query: "" })).length
                  }
                  active={filter.kind === id}
                  onClick={() => setFilter((current) => ({ ...current, kind: id }))}
                />
              ))
            : undefined
        }
        filters={
          entries?.length ? (
            <>
              {outputs > 0 && (
                <FilterTab
                  label="Open output"
                  count={outputs}
                  active={openOutput}
                  onClick={() => setOpenOutput((open) => !open)}
                />
              )}
              <FilterField
                label="Filter lines"
                autoComplete="off"
                aria-keyshortcuts="/"
                value={filter.query}
                onChange={(event) =>
                  setFilter((current) => ({ ...current, query: event.target.value }))
                }
                ref={focusFilterOnSlash}
              />
            </>
          ) : undefined
        }
      />
      <main>
        {!runId && (
          <Notice>This link does not name a run. Open the transcript from a run in Paws.</Notice>
        )}
        {runId && load.state === "loading" && <Notice>Loading the transcript…</Notice>}
        {load.state === "failed" && (
          <Notice>
            {load.message}{" "}
            {load.message.startsWith("Sign in") && <a href={dashboardPath()}>Open Paws</a>}
          </Notice>
        )}
        {entries && entries.length === 0 && <Notice>Waiting for agent output.</Notice>}
        {entries && entries.length > 0 && (
          <TranscriptSessions entries={entries} filter={filter} openOutput={openOutput} />
        )}
      </main>
      {away && entries && entries.length > 0 && (
        <Button
          type="button"
          size="sm"
          onClick={() => jump.current()}
          aria-label={fresh > 0 ? `Jump to latest message, ${fresh} new` : "Jump to latest message"}
          className="transcript-latest"
        >
          {fresh > 0 ? `Latest, ${fresh} new` : "Latest"}
        </Button>
      )}
      <KeyboardFooter
        shortcuts={[
          ["/", "filter"],
          ["o", "open output"],
          ["l", "latest"],
        ]}
      />
    </div>
  );
}

const root = typeof document === "undefined" ? null : document.querySelector<HTMLElement>("#app");
if (root) {
  initializeAppearance();
  const runId = transcriptRunId(location.pathname);
  document.title = runId ? `Transcript · ${runId} · Paws` : "Transcript · Paws";
  createRoot(root).render(<TranscriptPage runId={runId} />);
}
