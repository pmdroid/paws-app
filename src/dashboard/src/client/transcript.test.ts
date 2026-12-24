import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { TranscriptEntry } from "../contract";
import {
  entryKind,
  matchesFilter,
  parseTranscript,
  transcriptFeedKind,
  TranscriptSessions,
  transcriptRunId,
} from "./transcript";

test("the transcript page reads its run from the engine path", () => {
  expect(transcriptRunId("/dashboard/runs/run_01-abc/transcript")).toBe("run_01-abc");
  expect(transcriptRunId("/dashboard/runs/run_01-abc/transcript/")).toBe("run_01-abc");
  expect(transcriptRunId("/dashboard/runs/../transcript")).toBeNull();
  expect(transcriptRunId("/dashboard/runs/run_01-abc")).toBeNull();
});

test("the transcript page accepts only well-formed entries", () => {
  const entry = { at: "2026-10-19T10:00:00.000Z", kind: "tool" as const, text: "ls", session: 1 };
  expect(parseTranscript([entry])).toEqual([entry]);
  expect(parseTranscript([{ ...entry, session: 0 }])).toBeNull();
  expect(parseTranscript([{ ...entry, kind: "shell" }])).toBeNull();
  expect(parseTranscript([{ ...entry, text: 1 }])).toBeNull();
  expect(parseTranscript({ entries: [entry] })).toBeNull();
});

test("each transcript line is a feed entry with the issue page's icon, title and fold", async () => {
  const window = new Window({ url: "http://127.0.0.1:8787/dashboard/runs/run_1/transcript" });
  const names = ["window", "document", "navigator", "Node", "Element", "HTMLElement", "Event"];
  const saved = names.map((name) => [name, (globalThis as Record<string, unknown>)[name]] as const);
  for (const name of names)
    (globalThis as Record<string, unknown>)[name] =
      name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  try {
    const line = (kind: TranscriptEntry["kind"], text: string): TranscriptEntry => ({
      at: "2026-11-03T12:04:18.000Z",
      kind,
      text,
      session: 1,
    });
    const container = window.document.createElement("div");
    window.document.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);
    await act(async () =>
      root.render(
        createElement(TranscriptSessions, {
          entries: [
            line("system", "I'll fix the renewal window."),
            line("ok", "18 pass · 0 fail"),
            line("prompt", "Closeout findings: test failed"),
            line("system", "Agent turn ended: end_turn"),
            line("err", "lease expired"),
            line("tool", "Read · completed"),
            line("thought", "thinking"),
            line("action", "edit"),
            line("elicitation", "Which window?"),
          ],
        }),
      ),
    );
    const icons = [...container.querySelectorAll("[data-feed-icon]")].map((icon) =>
      icon.getAttribute("data-feed-icon"),
    );
    expect(icons).toEqual([
      "agent",
      "pass",
      "note",
      "running",
      "error",
      "terminal",
      "agent",
      "terminal",
      "input",
    ]);
    const entries = [...container.querySelectorAll("article.issue-feed-entry")];
    expect(entries).toHaveLength(9);
    expect(entries[0]!.querySelector("b")?.textContent).toBe("Agent");
    expect(entries[0]!.querySelector("p.issue-feed-text")?.textContent).toBe(
      "I'll fix the renewal window.",
    );
    expect(entries[5]!.querySelector("b")?.textContent).toBe("Read · completed");
    expect(container.querySelector(".issue-feed")?.getAttribute("role")).toBe("log");
    expect(transcriptFeedKind(line("system", "Agent turn ended: cancelled")).icon).toBe("running");
    expect(entryKind(line("system", "Agent turn ended: cancelled"))).toBe("Turn");
    const diff = transcriptFeedKind(line("tool", "Edit\n@@ -1 +1 @@\n-a\n+b"));
    expect(diff).toMatchObject({ icon: "edit", rest: "Diff preview", diff: true });
    await act(async () => root.unmount());
  } finally {
    for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
    delete (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
    await window.happyDOM.close();
  }
});

test("the transcript page shows the latest session and keeps earlier ones behind a button", async () => {
  const window = new Window({ url: "http://127.0.0.1:8787/dashboard/runs/run_1/transcript" });
  const names = ["window", "document", "navigator", "Node", "Element", "HTMLElement", "Event"];
  const saved = names.map((name) => [name, (globalThis as Record<string, unknown>)[name]] as const);
  for (const name of names)
    (globalThis as Record<string, unknown>)[name] =
      name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  try {
    const entry = (session: number, text: string): TranscriptEntry => ({
      at: `2026-11-03T1${session}:00:00.000Z`,
      kind: "system",
      text,
      session,
    });
    const container = window.document.createElement("div");
    window.document.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);
    await act(async () =>
      root.render(
        createElement(TranscriptSessions, {
          entries: [entry(1, "first"), entry(2, "second"), entry(3, "third")],
        }),
      ),
    );
    const headings = () =>
      [...container.querySelectorAll("h2")].map((heading) => heading.textContent ?? "");
    const button = container.querySelector("button")!;
    expect(button.textContent).toBe("Earlier sessions (2)");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(headings()).toHaveLength(1);
    expect(headings()[0]).toStartWith("Session 3, started ");
    expect(container.textContent).not.toContain("first");
    await act(async () => button.click());
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(headings().map((heading) => heading.split(",")[0])).toEqual([
      "Session 1",
      "Session 2",
      "Session 3",
    ]);
    const text = container.textContent ?? "";
    expect(text.indexOf("first")).toBeLessThan(text.indexOf("second"));
    expect(text.indexOf("second")).toBeLessThan(text.indexOf("third"));
    const show = async (query: string) =>
      await act(async () =>
        root.render(
          createElement(TranscriptSessions, {
            entries: [entry(1, "first"), entry(2, "second"), entry(3, "third")],
            filter: { kind: "all", query },
          }),
        ),
      );
    await show("FIRST");
    expect(container.querySelector("button")).toBeNull();
    expect(headings().map((heading) => heading.split(",")[0])).toEqual(["Session 1"]);
    await show("nothing");
    expect(container.textContent).toBe("No lines match this filter.");
    await act(async () => root.unmount());
  } finally {
    for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
    delete (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
    await window.happyDOM.close();
  }
});

test("the full transcript colours diffs, uses the 24-hour clock and opens the last output", async () => {
  const window = new Window({ url: "http://127.0.0.1:8787/dashboard/runs/run_1/transcript" });
  const names = ["window", "document", "navigator", "Node", "Element", "HTMLElement", "Event"];
  const saved = names.map((name) => [name, (globalThis as Record<string, unknown>)[name]] as const);
  for (const name of names)
    (globalThis as Record<string, unknown>)[name] =
      name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  try {
    const line = (kind: TranscriptEntry["kind"], text: string): TranscriptEntry => ({
      at: "2026-11-03T21:04:18.000Z",
      kind,
      text,
      session: 1,
    });
    const container = window.document.createElement("div");
    window.document.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);
    await act(async () =>
      root.render(
        createElement(TranscriptSessions, {
          entries: [
            line("tool", "ls\nREADME.md"),
            line("tool", "Edited a.ts\n@@ -1 +1 @@\n-<a>\n+b"),
            line("tool", "bun test\n3 pass"),
            line("ok", "typecheck: 0 errors"),
          ],
        }),
      ),
    );
    const folds = [...container.querySelectorAll("details.issue-feed-fold")];
    expect(folds.map((fold) => fold.hasAttribute("open"))).toEqual([false, true, true]);
    const diff = [...folds[1]!.querySelectorAll("[data-diff]")].map((span) => [
      span.getAttribute("data-diff"),
      span.textContent,
    ]);
    expect(diff).toEqual([
      ["hunk", "@@ -1 +1 @@"],
      ["del", "-<a>"],
      ["add", "+b"],
    ]);
    expect(container.querySelector("time")?.textContent).toMatch(/^\d{2}:\d{2}$/);
    await act(async () => root.unmount());
  } finally {
    for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
    delete (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
    await window.happyDOM.close();
  }
});

test("the transcript filters split messages, tools and errors", () => {
  const kinds = (kind: "messages" | "tools" | "errors") =>
    (["thought", "action", "tool", "elicitation", "system", "ok", "err", "prompt"] as const).filter(
      (entry) =>
        matchesFilter(
          { at: "2026-11-03T12:04:18.000Z", kind: entry, text: "" },
          { kind, query: "" },
        ),
    );
  expect(kinds("messages")).toEqual(["thought", "elicitation", "system", "ok", "prompt"]);
  expect(kinds("tools")).toEqual(["action", "tool"]);
  expect(kinds("errors")).toEqual(["err"]);
});
