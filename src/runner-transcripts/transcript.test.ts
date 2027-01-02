import { expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fullAgentTranscript as parseTranscript, readLocalAgentTranscript } from "./transcript";
import { setJournalSink } from "../journal";

function tempHome() {
  return mkdtempSync(join(tmpdir(), "paws-transcript-"));
}

function fullAgentTranscript(home: string, runId: string, at: string, env: NodeJS.ProcessEnv) {
  return parseTranscript(
    [readLocalAgentTranscript(home, `${runId}-classify`), readLocalAgentTranscript(home, runId)],
    at,
    env,
  );
}

function message(text: string) {
  return {
    event: {
      type: "session_update",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
    },
  };
}

test("transcript reader refuses outside directories, symlink files and incomplete records", () => {
  const home = tempHome();
  const outside = tempHome();
  mkdirSync(join(home, "runs"));
  writeFileSync(join(outside, "acp.jsonl"), JSON.stringify(message("outside")) + "\n");
  symlinkSync(outside, join(home, "runs", "outside"));
  expect([...fullAgentTranscript(home, "outside", new Date(0).toISOString(), {})]).toEqual([]);
  mkdirSync(join(home, "runs", "file-link"));
  symlinkSync(join(outside, "acp.jsonl"), join(home, "runs", "file-link", "acp.jsonl"));
  expect([...fullAgentTranscript(home, "file-link", new Date(0).toISOString(), {})]).toEqual([]);
  expect([...fullAgentTranscript(home, "../outside", new Date(0).toISOString(), {})]).toEqual([]);
});

test("untimed lines take the previous line's time, and a partly written last line is skipped quietly", () => {
  const home = tempHome();
  mkdirSync(join(home, "runs", "resumed-run"), { recursive: true });
  const start = "2026-11-03T18:00:00.000Z";
  const first = "2026-11-03T18:05:00.000Z";
  const last = "2026-11-03T18:28:00.000Z";
  const tool = (title: string, t?: string) => ({
    ...(t ? { t } : {}),
    event: { type: "session_update", update: { sessionUpdate: "tool_call", title } },
  });
  writeFileSync(
    join(home, "runs", "resumed-run", "acp.jsonl"),
    [tool("before"), tool("first", first), tool("a"), tool("b"), tool("c"), tool("last", last)]
      .map((x) => JSON.stringify(x) + "\n")
      .join("") + '{"event":{"type":"progr',
  );
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  try {
    expect(
      [...fullAgentTranscript(home, "resumed-run", start, {})].map((x) => [x.text, x.at]),
    ).toEqual([
      ["before", start],
      ["first", first],
      ["a", first],
      ["b", first],
      ["c", first],
      ["last", last],
    ]);
  } finally {
    restore();
  }
  expect(lines.filter((line) => line.includes("transcript.readFile.parse"))).toEqual([]);
});

test("each line that opens a session begins the next one, and the same words elsewhere don't", () => {
  const home = tempHome();
  mkdirSync(join(home, "runs", "sessions-run"), { recursive: true });
  mkdirSync(join(home, "runs", "sessions-run-classify"), { recursive: true });
  const progress = (text: string) => ({ event: { type: "progress", text } });
  const opens = (text: string) => ({ event: { type: "progress", text, sessionStart: true } });
  writeFileSync(
    join(home, "runs", "sessions-run-classify", "acp.jsonl"),
    JSON.stringify(message("Classifying")) + "\n",
  );
  writeFileSync(
    join(home, "runs", "sessions-run", "acp.jsonl"),
    [
      message("Before any start"),
      opens("Starting on runner-a.\n"),
      message("First work"),
      opens("Continuing the agent's session on runner-a.\n"),
      message("Follow-up\n"),
      progress("Starting on the tests."),
      opens("Starting a new session on runner-b; runner-a is unavailable.\n"),
      message("Fresh start"),
    ]
      .map((x) => JSON.stringify(x) + "\n")
      .join(""),
  );
  expect(
    [...fullAgentTranscript(home, "sessions-run", new Date(0).toISOString(), {})].map((x) => [
      x.session,
      x.text,
    ]),
  ).toEqual([
    [1, "Classifying"],
    [1, "Before any start"],
    [1, "Starting on runner-a.\n"],
    [1, "First work"],
    [2, "Continuing the agent's session on runner-a.\n"],
    [2, "Follow-up\n"],
    [2, "Starting on the tests."],
    [3, "Starting a new session on runner-b; runner-a is unavailable.\n"],
    [3, "Fresh start"],
  ]);
});

test("the runner's own transcript of each turn is a session, and its end is marked", () => {
  const turn = (text: string) => [
    { type: "acp", event: { type: "session_started", role: "implementer", sessionId: "s" } },
    { type: "acp", ...message(text) },
    { type: "acp", event: { type: "prompt_complete", stopReason: "end_turn" } },
  ];
  const bytes = Buffer.from(
    [...turn("First"), ...turn("Second")].map((x) => JSON.stringify(x) + "\n").join(""),
  );
  expect(
    [...parseTranscript([bytes], new Date(0).toISOString(), {})].map((x) => [
      ...[x.session, x.text, x.turnEnded],
    ]),
  ).toEqual([
    [1, "First", undefined],
    [1, "Agent turn ended: end_turn", true],
    [2, "Second", undefined],
    [2, "Agent turn ended: end_turn", true],
  ]);
});

test("a transcript from before the field opens as one session, with the end of its turn", () => {
  const home = tempHome();
  mkdirSync(join(home, "runs", "old-run"), { recursive: true });
  writeFileSync(
    join(home, "runs", "old-run", "acp.jsonl"),
    [
      { event: { type: "progress", text: "Starting on runner-a.\n" } },
      message("One"),
      { event: { type: "prompt_complete", stopReason: "end_turn" } },
      { event: { type: "progress", text: "Starting on runner-a.\n" } },
      message("Two"),
    ]
      .map((x) => JSON.stringify(x) + "\n")
      .join(""),
  );
  expect(
    [...fullAgentTranscript(home, "old-run", new Date(0).toISOString(), {})].map((x) => [
      ...[x.session, x.text, x.turnEnded],
    ]),
  ).toEqual([
    [1, "Starting on runner-a.\n", undefined],
    [1, "One", undefined],
    [1, "Agent turn ended: end_turn", true],
    [1, "Starting on runner-a.\n", undefined],
    [1, "Two", undefined],
  ]);
});
