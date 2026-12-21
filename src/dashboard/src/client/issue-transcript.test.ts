import { describe, expect, test } from "bun:test";
import type { StatusActivity, StatusRun } from "../contract";
import {
  OUTPUT_CHARS,
  OUTPUT_LINES,
  TIMELINE_LIMIT,
  boundOutput,
  entryBodyKind,
  splitEntry,
  steeringFor,
  transcriptPreview,
  type TranscriptPreviewInput,
} from "./issue-transcript";

function run(activity: StatusActivity[]): StatusRun {
  return {
    id: "run-1",
    itemId: "ENG-1",
    state: "running",
    agent: "claude",
    reviewer: "codex",
    startedAt: "2026-12-21T10:00:00.000Z",
    attempt: 1,
    summary: "",
    activity,
    links: [],
  };
}

function line(index: number, kind: StatusActivity["kind"] = "thought", text?: string) {
  return {
    at: new Date(Date.UTC(2026, 11, 21, 10, 0, index)).toISOString(),
    kind,
    text: text ?? `Update ${index}`,
  };
}

function preview(change: Partial<TranscriptPreviewInput> = {}): string {
  return transcriptPreview({
    run: run([line(1), line(2)]),
    steering: { kind: "unavailable", linearSession: false },
    disconnected: false,
    transcriptHref: "/dashboard/runs/run-1/transcript",
    open: () => false,
    plain: (text) => text,
    ...change,
  });
}

describe("empty states", () => {
  test("no run says so and offers no transcript link or steering", () => {
    const html = preview({ run: undefined, steering: { kind: "none" }, transcriptHref: null });
    expect(html).toContain("No agent run yet.");
    expect(html).not.toContain("Open full transcript");
    expect(html).not.toContain("Guide the agent");
  });

  test("a run without updates says no updates yet and keeps the Full transcript button", () => {
    const html = preview({ run: run([]) });
    expect(html).toContain("No agent updates yet.");
    expect(html).toContain('data-action="issue-full" data-full="true"');
    expect(html).not.toContain("issue-transcript-list");
  });

  test("full transcript shows every update and links the run's transcript page", () => {
    const activity = Array.from({ length: TIMELINE_LIMIT + 5 }, (_, index) => line(index));
    const html = preview({ run: run(activity), full: true });
    expect(html.match(/class="issue-transcript-entry"/g)?.length).toBe(TIMELINE_LIMIT + 5);
    expect(html).toContain("<span>Full agent transcript</span>");
    expect(html).toContain('href="/dashboard/runs/run-1/transcript"');
    expect(html).not.toContain('data-full="true"');
  });
});

describe("the bounded timeline", () => {
  test("shows the latest updates newest first and says how many it left out", () => {
    const activity = Array.from({ length: TIMELINE_LIMIT + 5 }, (_, index) => line(index));
    const html = preview({ run: run(activity) });
    expect(html.match(/class="issue-transcript-entry"/g)?.length).toBe(TIMELINE_LIMIT);
    expect(html).toContain(
      `Latest ${TIMELINE_LIMIT} of ${TIMELINE_LIMIT + 5} updates, newest first.`,
    );
    expect(html).not.toContain(">Update 4<");
    expect(html.indexOf(`>Update ${TIMELINE_LIMIT + 4}<`)).toBeLessThan(
      html.indexOf(`>Update ${TIMELINE_LIMIT + 3}<`),
    );
  });

  test("every entry carries its time and a plain kind label", () => {
    const html = preview({ run: run([line(1, "tool", "bun test"), line(2, "err", "Failed")]) });
    expect(html).toContain('<time datetime="2026-12-21T10:00:01.000Z"');
    expect(html).toContain('data-kind="tool">Tool<');
    expect(html).toContain('data-kind="err">Error<');
  });

  test("text is escaped and passes through the plain-text filter", () => {
    const html = preview({
      run: run([line(1, "thought", '<img src=x onerror="alert(1)"> PAS-1-internal')]),
      plain: (text) => text.replace("-internal", ""),
    });
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
    expect(html).toContain("PAS-1</span>");
  });
});

describe("expandable output", () => {
  const output = Array.from({ length: OUTPUT_LINES + 10 }, (_, index) => `line ${index}`).join(
    "\n",
  );
  const tool = run([line(1, "tool", `bun test\n${output}`)]);

  test("command output stays closed with its line count until opened", () => {
    const html = preview({ run: tool });
    expect(html).toContain("Show command output");
    expect(html).toContain(`${OUTPUT_LINES + 10} lines`);
    expect(html).toContain('data-item="transcript:run-1:0"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("issue-transcript-output");
  });

  test("opened output keeps its last lines and links to the full transcript", () => {
    const html = preview({ run: tool, open: (key) => key === "transcript:run-1:0" });
    expect(html).toContain("Hide command output");
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain(`line ${OUTPUT_LINES + 9}`);
    expect(html).not.toContain("line 9\n");
    expect(html).toContain(`Last ${OUTPUT_LINES} of ${OUTPUT_LINES + 10} lines.`);
    expect(html).toContain("Open the full transcript</a> for the rest.");
  });

  test("without a transcript link the cut note still points at the full transcript", () => {
    const html = preview({ run: tool, open: () => true, transcriptHref: null });
    expect(html).toContain("The full transcript has the rest.");
  });

  test("a diff preview keeps its start and marks added and removed lines", () => {
    const diff = [
      "Edited src/a.ts",
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,2 +1,2 @@",
      "-old",
      "+new",
      " same",
    ].join("\n");
    const html = preview({ run: run([line(1, "action", diff)]), open: () => true });
    expect(html).toContain("Hide diff preview");
    expect(html).toContain('data-diff="add">+new<');
    expect(html).toContain('data-diff="del">-old<');
    expect(html).toContain('data-diff="hunk">@@ -1,2 +1,2 @@<');
    expect(html).toContain('data-diff="file">--- a/src/a.ts<');
    expect(html).not.toContain("issue-transcript-cut");
  });

  test("a long agent update is summarized and opens as text, not as code", () => {
    const long = `${"word ".repeat(80)}end`;
    const html = preview({ run: run([line(1, "thought", long)]), open: () => true });
    expect(html).toContain("…</span>");
    expect(html).toContain("Hide full update");
    expect(html).toContain('class="issue-transcript-text"');
  });

  test("a one-line update has no toggle", () => {
    expect(preview()).not.toContain("section-toggle");
  });
});

describe("output bounds", () => {
  test("a short body is shown whole", () => {
    expect(boundOutput("a\nb", "tail")).toEqual({ text: "a\nb", shown: 2, total: 2 });
  });

  test("a very long line is cut at the character limit", () => {
    const bounded = boundOutput("x".repeat(OUTPUT_CHARS * 2), "head");
    expect(bounded.text.length).toBe(OUTPUT_CHARS);
    expect(bounded.total).toBe(1);
  });

  test("diffs are recognized from their headers and commands are output", () => {
    expect(entryBodyKind(line(1, "tool"), "@@ -1 +1 @@\n-a\n+b")).toBe("diff");
    expect(entryBodyKind(line(1, "tool"), "ok")).toBe("output");
    expect(entryBodyKind(line(1, "thought"), "more words")).toBe("text");
  });

  test("the summary is the first line", () => {
    expect(splitEntry("first\n\nsecond")).toEqual({ summary: "first", body: "second" });
    expect(splitEntry("only")).toEqual({ summary: "only", body: "" });
  });
});

describe("steering", () => {
  test("no run, an ended run and a live run each read differently", () => {
    expect(steeringFor("running", undefined, true)).toEqual({ kind: "none" });
    expect(steeringFor("merged", "done", true)).toEqual({ kind: "ended" });
    expect(steeringFor("stopped", "stopped", false)).toEqual({ kind: "ended" });
    expect(steeringFor("needs_human", "running", false)).toEqual({ kind: "ended" });
    expect(steeringFor("running", "running", true)).toEqual({
      kind: "unavailable",
      linearSession: true,
    });
    expect(steeringFor("awaiting_input", "awaiting_input", false)).toEqual({
      kind: "unavailable",
      linearSession: false,
    });
  });

  test("a live run is read-only here and names the gap, without a composer", () => {
    const html = preview();
    expect(html).toContain('data-steering="unavailable"');
    expect(html).toContain("Sending guidance from this page isn&#39;t available yet.");
    expect(html).not.toContain("Linear session");
    expect(html).not.toContain("<textarea");
    expect(html).not.toContain("<form");
  });

  test("with a Linear session the note points there", () => {
    const html = preview({ steering: { kind: "unavailable", linearSession: true } });
    expect(html).toContain("Reply in its Linear session to guide the agent.");
  });

  test("an ended run says it can't take guidance and keeps its timeline", () => {
    const html = preview({ steering: { kind: "ended" } });
    expect(html).toContain('data-steering="ended"');
    expect(html).toContain("This run has ended, so it can&#39;t take guidance.");
    expect(html).toContain(">Update 2<");
  });

  test("steering sits above the timeline", () => {
    const html = preview();
    expect(html.indexOf("Guide the agent")).toBeLessThan(html.indexOf("issue-transcript-list"));
  });
});

test("a disconnected run warns that the latest updates may be missing", () => {
  expect(preview({ disconnected: true })).toContain("data-transcript-disconnected");
  expect(preview()).not.toContain("data-transcript-disconnected");
});
