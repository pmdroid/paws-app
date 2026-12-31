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
    entries.push({ at: entry.at, kind: entry.kind, text: entry.text, session: entry.session });
  }
  return entries;
}

let shown: { runId: string; entries: TranscriptEntry[] } | null = null;
let wanted: string | null = null;
let loading = false;

export function runTranscript(runId: string): TranscriptEntry[] {
  wanted = runId;
  return shown?.runId === runId ? shown.entries : [];
}

function same(a: TranscriptEntry[], b: TranscriptEntry[]): boolean {
  const last = a.at(-1);
  const next = b.at(-1);
  return a.length === b.length && last?.at === next?.at && last?.text === next?.text;
}

export async function syncRunTranscript(paint: () => void): Promise<void> {
  if (loading || !wanted) return;
  const runId = wanted;
  wanted = null;
  loading = true;
  try {
    const response = await fetch(`/api/runs/transcript?run=${encodeURIComponent(runId)}`, {
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
    if (!response.ok) return;
    const entries = parseTranscript(await response.json());
    if (!entries) return;
    if (shown?.runId === runId && same(shown.entries, entries)) return;
    shown = { runId, entries };
    paint();
  } catch (error) {
    journalCaught(error, "runTranscript.syncRunTranscript", null);
  } finally {
    loading = false;
  }
}
