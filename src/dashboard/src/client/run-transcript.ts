import { journalCaught } from "../journal";
import { ACTIVITY_KINDS, type TranscriptEntry } from "../contract";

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
    entries.push({
      at: entry.at,
      kind: entry.kind,
      text: entry.text,
      session: entry.session,
      ...(entry.pawsUpdate === true ? { pawsUpdate: true } : {}),
      ...(entry.turnEnded === true ? { turnEnded: true } : {}),
    });
  }
  return entries;
}

/* Why: The last lines of a run can arrive after its end, so its transcript is complete once a load brings nothing new. */
let shown: { runId: string; entries: TranscriptEntry[]; complete: boolean } | null = null;
let wanted: string | null = null;
let over = false;
let loading: { runId: string; stop: AbortController } | null = null;

export function runTranscript(runId: string, ended = false): TranscriptEntry[] {
  over = ended;
  wanted = runId;
  return shown?.runId === runId ? shown.entries : [];
}

function same(a: TranscriptEntry[], b: TranscriptEntry[]): boolean {
  return (
    a.length === b.length &&
    a.every((entry, index) => {
      const next = b[index]!;
      return (
        entry.at === next.at &&
        entry.kind === next.kind &&
        entry.pawsUpdate === next.pawsUpdate &&
        entry.text === next.text &&
        entry.session === next.session &&
        entry.turnEnded === next.turnEnded
      );
    })
  );
}

/* Invariant: Only the run asked for last is kept. A repaint that asks for the run just loaded waits for the next call, so painting never fetches in a loop. */
export async function syncRunTranscript(paint: () => void): Promise<void> {
  if (!wanted || loading?.runId === wanted) return;
  loading?.stop.abort();
  const ended = over;
  if (ended && shown?.runId === wanted && shown.complete) {
    loading = wanted = null;
    return;
  }
  const own = { runId: wanted, stop: new AbortController() };
  const { runId } = own;
  const left = () => loading !== own || (wanted !== null && wanted !== runId);
  loading = own;
  wanted = null;
  try {
    const response = await fetch(`/api/runs/transcript?run=${encodeURIComponent(runId)}`, {
      headers: { Accept: "application/json" },
      cache: "no-store",
      signal: own.stop.signal,
    });
    const entries = response.ok ? parseTranscript(await response.json()) : null;
    if (!entries || left()) return;
    if (shown?.runId === runId && same(shown.entries, entries)) {
      shown.complete = ended;
      return;
    }
    shown = { runId, entries, complete: false };
    paint();
  } catch (error) {
    if (!own.stop.signal.aborted) journalCaught(error, "runTranscript.syncRunTranscript", null);
  } finally {
    if (loading === own) {
      loading = null;
      if (wanted !== runId) await syncRunTranscript(paint);
    }
  }
}
