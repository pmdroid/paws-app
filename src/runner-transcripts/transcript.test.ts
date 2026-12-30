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

test("a failing workspace hook shows on the run page as an error", () => {
  const home = tempHome();
  mkdirSync(join(home, "runs", "hook-run"), { recursive: true });
  writeFileSync(
    join(home, "runs", "hook-run", "acp.jsonl"),
    `${JSON.stringify({
      t: "2026-10-22T10:00:00.000Z",
      event: {
        type: "hook_failed",
        hookId: "hook_fmt",
        hookEvent: "after_edit",
        command: "bun run fmt",
        reason: "exited with 1: fmt failed",
      },
    })}\n`,
  );
  expect([...fullAgentTranscript(home, "hook-run", new Date(0).toISOString(), {})]).toEqual([
    {
      at: "2026-10-22T10:00:00.000Z",
      kind: "err",
      text: "Workspace hook failed (after a file edit): bun run fmt · exited with 1: fmt failed",
      session: 1,
    },
  ]);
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

test("each start line the runner backend writes begins the next session", () => {
  const home = tempHome();
  mkdirSync(join(home, "runs", "sessions-run"), { recursive: true });
  mkdirSync(join(home, "runs", "sessions-run-classify"), { recursive: true });
  const progress = (text: string) => ({ event: { type: "progress", text } });
  writeFileSync(
    join(home, "runs", "sessions-run-classify", "acp.jsonl"),
    JSON.stringify(message("Classifying")) + "\n",
  );
  writeFileSync(
    join(home, "runs", "sessions-run", "acp.jsonl"),
    [
      message("Before any start"),
      progress("Starting on runner-a.\n"),
      message("First work"),
      progress("Continuing the agent's session on runner-a.\n"),
      message("Follow-up"),
      progress("Starting a new session on runner-b; runner-a is unavailable.\n"),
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
    [1, "Starting on runner-a.\nFirst work"],
    [2, "Continuing the agent's session on runner-a.\nFollow-up"],
    [3, "Starting a new session on runner-b; runner-a is unavailable.\nFresh start"],
  ]);
});

test("a transcript without start lines is one session", () => {
  const home = tempHome();
  mkdirSync(join(home, "runs", "old-run"), { recursive: true });
  writeFileSync(
    join(home, "runs", "old-run", "acp.jsonl"),
    [message("One"), { event: { type: "progress", text: "Tool: ls" } }, message("Two")]
      .map((x) => JSON.stringify(x) + "\n")
      .join(""),
  );
  expect(
    [...fullAgentTranscript(home, "old-run", new Date(0).toISOString(), {})].map((x) => x.session),
  ).toEqual([1, 1, 1]);
});
