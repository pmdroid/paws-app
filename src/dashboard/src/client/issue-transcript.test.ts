import { describe, expect, test } from "bun:test";
import {
  setTranscriptFilters,
  toggleTranscriptFilter,
  transcriptFilters,
} from "./transcript-filter";
import type { StatusActivity, StatusRun } from "../contract";
import {
  OUTPUT_CHARS,
  OUTPUT_LINES,
  TIMELINE_LIMIT,
  boundOutput,
  entryBodyKind,
  splitEntry,
  steerFor,
  steerForm,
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
    filters: ["messages", "tools", "results", "changes", "events", "errors"],
    disconnected: false,
    transcriptHref: "/dashboard/runs/run-1/transcript",
    open: () => false,
    plain: (text) => text,
    ...change,
  });
}

test("completed checks sit between earlier messages and the agent’s next update", () => {
  const html = preview({
    run: run([line(1), line(3)]),
    setup: "<details>Setup and agent checks</details>",
    setupAt: Date.parse(line(2).at),
    questions: "<section>How should I continue?</section>",
  });
  expect(html).toMatch(/Update 1.*Setup and agent checks.*Update 3.*How should I continue/s);
  expect(html.match(/Setup and agent checks/g)).toHaveLength(1);
});

describe("empty states", () => {
  test("no run says so and offers no transcript link", () => {
    const html = preview({ run: undefined, transcriptHref: null });
    expect(html).toContain("No agent run yet.");
    expect(html).not.toContain("Open full transcript");
    expect(html).not.toContain("<form");
  });

  test("a run without updates says no updates yet and keeps the Full transcript button", () => {
    const html = preview({ run: run([]) });
    expect(html).toContain("No agent updates yet.");
    expect(html).toContain('data-action="issue-full" data-full="true"');
    expect(html).not.toContain('class="issue-feed"');
  });

  test("full transcript shows every update and links the run's transcript page", () => {
    const activity = Array.from({ length: TIMELINE_LIMIT + 5 }, (_, index) => line(index));
    const html = preview({ run: run(activity), full: true });
    expect(html.match(/class="issue-feed-entry"/g)?.length).toBe(TIMELINE_LIMIT + 5);
    expect(html).toContain("<span>Full agent transcript</span>");
    expect(html).toContain('href="/dashboard/runs/run-1/transcript"');
    expect(html).not.toContain('data-full="true"');
  });
});

describe("transcript filters", () => {
  test("a fresh view shows messages and still offers the question when all messages are hidden", () => {
    const activity = [
      line(0, "system", "Started a session"),
      line(1, "thought", "Reading the report"),
      line(2, "tool", "Read files"),
      line(3, "err", "Missing file"),
      line(4, "prompt", "Toni replied."),
    ];
    const view = () =>
      preview({
        run: run(activity),
        filters: transcriptFilters(),
        questions: "<form>Choose a report</form>",
      });
    try {
      expect(transcriptFilters()).toEqual(["messages"]);
      expect(view()).toContain("Reading the report");
      expect(view()).toContain("Toni replied.");
      expect(view()).not.toContain("Read files");
      expect(view()).not.toContain("Started a session");
      expect(view()).not.toContain("Missing file");
      toggleTranscriptFilter("tools");
      expect(view()).toContain("Read files");
      toggleTranscriptFilter("messages");
      expect(view()).not.toContain("Reading the report");
      expect(view()).toContain("Choose a report");
      toggleTranscriptFilter("all");
      expect(view()).toContain("Missing file");
      expect(view()).toContain("Started a session");
      toggleTranscriptFilter("reset");
      expect(transcriptFilters()).toEqual(["messages"]);
    } finally {
      setTranscriptFilters(["messages"]);
    }
  });

  test("the feed limits matching rows and keeps the same fold keys as the unfiltered feed", () => {
    const activity = [
      line(0, "system"),
      line(1, "thought", "Plan\nDetails"),
      ...Array.from({ length: TIMELINE_LIMIT }, (_, i) => line(2 + i, "tool")),
    ];
    const html = preview({
      run: run(activity),
      filters: ["messages"],
      open: (key) => key === "transcript:run-1:1",
    });
    expect(html).toContain("Details");
    expect(html).toContain('data-item="transcript:run-1:1"');
    expect(html).not.toContain("Latest 20");
    expect(preview({ run: run(activity), filters: ["errors"] })).toContain(
      "No updates match this filter.",
    );
  });
});

describe("the bounded feed", () => {
  test("shows the latest updates oldest first and says how many it left out", () => {
    const activity = Array.from({ length: TIMELINE_LIMIT + 5 }, (_, index) => line(index));
    const html = preview({ run: run(activity) });
    expect(html.match(/class="issue-feed-entry"/g)?.length).toBe(TIMELINE_LIMIT);
    expect(html).toContain(`Latest ${TIMELINE_LIMIT} of ${TIMELINE_LIMIT + 5} updates.`);
    expect(html).not.toContain("newest first");
    expect(html).not.toContain(">Update 4<");
    expect(html.indexOf(`>Update ${TIMELINE_LIMIT + 3}<`)).toBeLessThan(
      html.indexOf(`>Update ${TIMELINE_LIMIT + 4}<`),
    );
  });

  test("an agent update is an article with the agent icon, a bold title, its time and a paragraph", () => {
    const html = preview({ run: run([line(1, "thought", "I'll check the save path.")]) });
    expect(html).toContain('role="feed"');
    expect(html).toContain(
      '<article class="issue-feed-entry" data-feed-kind="thought" tabindex="-1"><svg class="issue-feed-icon" data-feed-icon="agent"',
    );
    expect(html).toContain(
      '<div class="issue-feed-head"><b>claude</b><time datetime="2026-12-21T10:00:01.000Z"',
    );
    expect(html).toContain('<p class="issue-feed-text">I&#39;ll check the save path.</p>');
  });

  test("each kind takes the mock's icon, and other kinds use their first line as the title", () => {
    const html = preview({
      run: run([
        line(1, "tool", "bun test"),
        line(2, "err", "Failed"),
        line(3, "ok", "18 pass"),
        line(4, "system", "Implementation started with Claude."),
        line(5, "elicitation", "Should a match be case-sensitive?"),
        line(6, "prompt", "Pascal replied."),
      ]),
    });
    for (const icon of ["terminal", "error", "pass", "running", "input", "note"])
      expect(html).toContain(`data-feed-icon="${icon}"`);
    expect(html).toContain("<b>bun test</b>");
    expect(html).toContain("<b>Failed</b>");
    expect(html).toContain("<b>Agent asked</b>");
    expect(html).toContain('<p class="issue-feed-text">Should a match be case-sensitive?</p>');
  });

  test("text is escaped and passes through the plain-text filter", () => {
    const html = preview({
      run: run([line(1, "thought", '<img src=x onerror="alert(1)"> PAS-1-internal')]),
      plain: (text) => text.replace("-internal", ""),
    });
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
    expect(html).toContain("PAS-1</p>");
  });
});

describe("folds", () => {
  const output = Array.from({ length: OUTPUT_LINES + 10 }, (_, index) => `line ${index}`).join(
    "\n",
  );
  const tool = run([line(1, "tool", `bun test\n${output}`)]);

  test("command output is a closed fold with its line count until opened", () => {
    const html = preview({ run: tool });
    expect(html).toContain('<details class="issue-feed-fold">');
    expect(html).toContain('<span class="issue-feed-label">Command output</span>');
    expect(html).toContain(`<small class="issue-feed-detail">${OUTPUT_LINES + 10} lines</small>`);
    expect(html).toContain('data-action="section-toggle" data-item="transcript:run-1:0"');
    expect(html).toContain('data-open="false"');
    expect(html).not.toContain("<pre");
  });

  test("an opened fold keeps its last lines and links to the full transcript", () => {
    const html = preview({ run: tool, open: (key) => key === "transcript:run-1:0" });
    expect(html).toContain('<details class="issue-feed-fold" open>');
    expect(html).toContain('data-open="true"');
    expect(html).toContain(`line ${OUTPUT_LINES + 9}`);
    expect(html).not.toContain("line 9\n");
    expect(html).toContain(`Last ${OUTPUT_LINES} of ${OUTPUT_LINES + 10} lines.`);
    expect(html).toContain("Open the full transcript</a> for the rest.");
  });

  test("without a transcript link the cut note still points at the full transcript", () => {
    const html = preview({ run: tool, open: () => true, transcriptHref: null });
    expect(html).toContain("The full transcript has the rest.");
  });

  test("a diff opens by default, keeps its start and marks added and removed lines", () => {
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
    const html = preview({
      run: run([line(1, "action", diff)]),
      open: (_key, fallback) => fallback,
    });
    expect(html).toContain('data-feed-icon="edit"');
    expect(html).toContain('<details class="issue-feed-fold" open>');
    expect(html).toContain("Diff preview");
    expect(html).toContain('data-diff="add">+new<');
    expect(html).toContain('data-diff="del">-old<');
    expect(html).toContain('data-diff="hunk">@@ -1,2 +1,2 @@<');
    expect(html).toContain('data-diff="file">--- a/src/a.ts<');
    expect(html).not.toContain("issue-feed-cut");
  });

  test("a failure's output reads as its failure log", () => {
    const html = preview({ run: run([line(1, "err", "Tests failed\nexpected 1, got 2")]) });
    expect(html).toContain("View failure log");
  });

  test("a long agent update is summarized and opens as text, not as code", () => {
    const long = `${"word ".repeat(80)}end`;
    const html = preview({ run: run([line(1, "thought", long)]), open: () => true });
    expect(html).toContain("…</p>");
    expect(html).toContain("Full update");
    expect(html).toContain('class="issue-feed-more"');
    expect(html).not.toContain("<pre");
  });

  test("a one-line update has no fold", () => {
    expect(preview()).not.toContain("<details");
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

describe("the steer form", () => {
  const base = {
    status: "working" as const,
    item: "running" as const,
    run: "running" as const,
    messageItemId: "ENG-1",
    conflict: false,
  };

  test("shows only when the session takes a message and nothing else holds the item", () => {
    expect(steerFor({ ...base, messageItemId: null })).toBeNull();
    expect(steerFor({ ...base, run: undefined })).toBeNull();
    expect(steerFor({ ...base, status: "decision", item: "awaiting_input" })).toBeNull();
    expect(steerFor({ ...base, status: "done", item: "merged" })).toBeNull();
    expect(steerFor({ ...base, status: "stopped", item: "stopped" })).toBeNull();
    expect(steerFor(base)).toEqual({
      itemId: "ENG-1",
      prompt: "Steer the agent",
      reason: "",
      placeholder: "Add guidance or change the next step…",
    });
  });

  test("each state uses the mock's prompt and placeholder", () => {
    expect(steerFor({ ...base, conflict: true })?.placeholder).toBe(
      "Add guidance for resolving the conflict…",
    );
    expect(steerFor({ ...base, item: "verifying" })).toMatchObject({
      prompt: "Verifying the changes",
      placeholder: "Describe what needs to change…",
    });
    expect(steerFor({ ...base, status: "paused" })).toMatchObject({
      reason: "The agent will continue when you resume the item.",
      placeholder: "Optional instructions…",
    });
    expect(steerFor({ ...base, status: "failed", item: "needs_human" })?.placeholder).toBe(
      "Tell the agent how to fix the failure…",
    );
  });

  test("posts through the session message form with a disabled Send until there is text", () => {
    const html = steerForm(steerFor(base));
    expect(html).toContain(
      '<form class="issue-steer" id="issue-steer" data-session-message="ENG-1" data-steer>',
    );
    expect(html).toContain(
      '<label class="issue-steer-prompt" for="issue-steer-message">Steer the agent</label>',
    );
    expect(html).toContain('name="message"');
    expect(html).toContain('placeholder="Add guidance or change the next step…"');
    expect(html).toContain("data-steer-send disabled><svg");
    expect(html).toContain('role="status"');
    expect(html).not.toContain("issue-steer-reason");
    expect(steerForm(null)).toBe("");
  });

  test("a reason sits under the prompt and describes the box", () => {
    const html = steerForm(steerFor({ ...base, status: "paused" }));
    expect(html).toContain(
      '<p class="issue-steer-reason" id="issue-steer-reason">The agent will continue when you resume the item.</p>',
    );
    expect(html).toContain('aria-describedby="issue-steer-reason"');
  });
});

test("a disconnected run warns that the latest updates may be missing", () => {
  expect(preview({ disconnected: true })).toContain("data-transcript-disconnected");
  expect(preview()).not.toContain("data-transcript-disconnected");
});

test("the conversation weaves session guidance and previous decisions into the run without repeating agent updates", () => {
  const first = line(1, "thought", "I read `<code>.ts`.");
  const html = preview({
    run: run([first]),
    filters: ["messages"],
    session: {
      pawsOnly: true,
      mirrorQuestions: false,
      activities: [
        { at: first.at, kind: "thought", body: first.text },
        {
          at: line(2).at,
          kind: "action",
          body: "Jamie sent a message: Keep the header.",
          personMessage: true,
        },
      ],
      questions: [
        {
          id: "q",
          askedAt: line(3).at,
          body: "Use the existing format?",
          status: "answered",
          answer: "Yes <b>please</b>",
          answeredAt: line(4).at,
          answeredByName: "Chris",
        },
      ],
    },
  });
  expect(html.match(/I read/g)).toHaveLength(1);
  expect(html).toContain("<code>&lt;code&gt;.ts</code>");
  expect(html.indexOf("Keep the header.")).toBeGreaterThan(html.indexOf("I read"));
  expect(html.indexOf("Use the existing format?")).toBeGreaterThan(
    html.indexOf("Keep the header."),
  );
  expect(html).toContain("Yes &lt;b&gt;please&lt;/b&gt;");
  expect(html).toContain("<b>Jamie</b>");
  expect(html).toContain("<b>Chris</b>");
});
