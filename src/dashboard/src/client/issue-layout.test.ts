import { expect, test } from "bun:test";
import { fullStatusFixture, pageData } from "../../test/fixtures";
import type { ItemState, StatusItem } from "../contract";
import { ISSUE_SLOTS, viewToggle } from "./issue-layout";
import { render } from "./render";
import { setTranscriptFilters } from "./transcript-filter";

type Data = ReturnType<typeof pageData>;

function page(
  id: string,
  mode: "simple" | "detailed",
  change: (item: StatusItem, data: Data) => void = () => {},
  full = false,
): string {
  const data = pageData(fullStatusFixture(), { view: "issues", id });
  change(data.issue!.issue, data);
  return render({
    phase: "ready",
    error: null,
    engineUrl: null,
    ...data,
    issueViewMode: mode,
    issueFullTranscript: full,
  }).content as string;
}

function statusOf(html: string): string | undefined {
  return html.match(/data-issue-status="([a-z_]+)"/)?.[1];
}

test("the layout always renders every named slot, in both views", () => {
  for (const mode of ["simple", "detailed"] as const) {
    const html = page("ENG-102", mode);
    for (const slot of ISSUE_SLOTS) expect(html).toContain(`data-issue-slot="${slot}"`);
    expect(html).toContain('aria-label="Issue properties" data-issue-slot="rail"');
    expect(html).toContain(`data-issue-view="${mode}"`);
  }
});

test("the header's one view button swaps Simple and Detailed and leaves full transcript", () => {
  expect(viewToggle("detailed")).toEqual({
    label: "Simple view",
    action: "issue-mode",
    value: "simple",
  });
  expect(viewToggle("simple")).toEqual({
    label: "Detailed view",
    action: "issue-mode",
    value: "detailed",
  });
  expect(viewToggle("detailed", true)).toEqual({
    label: "Back to issue",
    action: "issue-full",
    value: "false",
  });
});

test("the intro reads code, title, then status with its start time and the item's actions", () => {
  const html = page("ENG-102", "detailed");
  const intro = html.slice(
    html.indexOf('<section class="issue-intro">'),
    html.indexOf("</section>"),
  );
  expect(intro).toContain('<code class="issue-code">ENG-102</code>');
  expect(intro.indexOf("issue-code")).toBeLessThan(intro.indexOf("issue-title"));
  expect(intro).toContain("<span>Agent working</span>");
  expect(intro).toContain('<small class="issue-started">Started at 21:40 UTC</small>');
  expect(intro).toContain('<div data-issue-slot="controls"><div id="execution-controls"');
  expect(intro).not.toContain("since delegated");
  const strip = html.slice(html.indexOf('data-issue-slot="stages"'));
  expect(strip.indexOf("Verification")).toBeGreaterThan(-1);
  expect(html.indexOf('data-issue-slot="stages"')).toBeLessThan(
    html.indexOf('data-issue-slot="simple"'),
  );
});

test("Both views put working updates in the transcript without a duplicate heading", () => {
  const simple = page("ENG-102", "simple");
  expect(simple).toContain(
    '<section data-issue-slot="simple" class="issue-simple" hidden></section>',
  );
  expect(simple).toContain(" is working…");
  expect(page("ENG-100", "simple")).not.toContain(" is working…");
  expect(page("ENG-102", "detailed")).toContain(
    '<section data-issue-slot="simple" class="issue-simple" hidden></section>',
  );
  expect(page("ENG-102", "simple", () => {}, true)).toContain(
    '<section data-issue-slot="simple" class="issue-simple" hidden></section>',
  );
});

test("the rail's Run details name the runner, attempt, elapsed time and source", () => {
  const rail = (html: string) => html.slice(html.indexOf('data-issue-slot="rail"'));
  const linked = rail(
    page("ENG-102", "detailed", (item, data) => {
      for (const run of data.issue!.runs) if (run.itemId === item.id) run.runner = "hetzner-02";
      item.pr = {
        number: 842,
        url: "https://github.com/acme/app/pull/842",
        size: { files: 2, additions: 60, deletions: 1 },
      };
    }),
  );
  expect(linked).toContain("Runner</dt><dd><code>hetzner-02</code></dd>");
  expect(linked).toContain("Elapsed</dt><dd>35m 00s</dd>");
  expect(linked).toContain("Changes</dt><dd>");
  expect(linked).toContain('<code data-diff="add">+60</code> <code data-diff="del">\u22121</code>');
  const standalone = rail(
    page("ENG-102", "detailed", (item, data) => {
      item.links = [];
      item.session = undefined;
      for (const run of data.issue!.runs) run.links = [];
    }),
  );
  expect(standalone).toContain("Source</dt><dd>Paws</dd>");
  expect(standalone).not.toContain("Linear");
  expect(linked).toContain("Source</dt><dd>Linear</dd>");
  expect(linked).toContain("2 files");
  expect(rail(page("ENG-99", "detailed"))).toContain("Runner</dt><dd>Not recorded</dd>");
  expect(rail(page("ENG-104", "detailed"))).toContain("Runner</dt><dd>Not placed yet</dd>");
});

test("working, paused, stopped, unavailable and completed each read differently", () => {
  const states: [string, (item: StatusItem, data: Data) => void, string, string][] = [
    ["working", () => {}, "Agent working", "execution-controls"],
    [
      "paused",
      (item, data) => {
        item.doing = { kind: "paused", runners: [], since: null };
        for (const run of data.issue!.runs) if (run.itemId === item.id) run.state = "paused";
      },
      "Paused.",
      "execution-controls",
    ],
    [
      "stopped",
      (item) => void (item.state = "stopped" as ItemState),
      "Stopped.",
      ">Agent stopped</span>",
    ],
    [
      "unavailable",
      (item) =>
        void (item.currentPhase = {
          code: "unknown",
          kind: "unknown",
          text: "No report",
        } as StatusItem["currentPhase"]),
      "Status unavailable.",
      "Check runners",
    ],
    ["done", (item) => void (item.state = "completed" as ItemState), "No action needed.", "Done"],
  ];
  for (const [kind, change, lead, marker] of states) {
    const html = page("ENG-102", "simple", change);
    expect(statusOf(html)).toBe(kind);
    if (kind === "working") expect(html).toContain("Agent transcript");
    else expect(html).toContain(`data-issue-next="${kind}"`);
    expect(html).toContain(lead);
    expect(html).toContain(marker);
  }
});

test("a needed decision and a failure are distinct from waiting", () => {
  expect(statusOf(page("ENG-100", "simple"))).toBe("decision");
  expect(statusOf(page("ENG-104", "simple"))).toBe("waiting");
  const failed = page("ENG-102", "simple", (item) => void (item.state = "needs_human"));
  expect(statusOf(failed)).toBe("failed");
  expect(failed).toContain("Execution stopped with an error and has nothing to ask.");
  const answeredStop = page("ENG-100", "simple", (item, data) => {
    data.issue!.questions = [];
    item.state = "needs_human";
  });
  expect(statusOf(answeredStop)).toBe("failed");
  expect(answeredStop).not.toContain("Closeout needs a decision");
});

test("Detailed keeps the checks and recent activity in the main column", () => {
  const simple = page("ENG-101", "simple");
  const detailed = page("ENG-101", "detailed");
  const rail = (html: string) => html.slice(html.indexOf('data-issue-slot="rail"'));
  const main = (html: string) =>
    html.slice(html.indexOf('data-issue-slot="main"'), html.indexOf('data-issue-slot="rail"'));
  expect(rail(detailed)).not.toContain('id="issue-closeout"');
  expect(main(detailed)).toContain('id="issue-closeout"');
  expect(rail(simple)).toContain("Issue details");
  expect(rail(simple)).not.toContain("Run details");
  expect(main(simple)).toContain("Agent transcript");
  expect(main(detailed)).toContain("Recent activity");
});

test("with no external issue the page keeps Paws navigation and leaves out tracker links", () => {
  const html = page("ENG-102", "simple", (item, data) => {
    item.links = [];
    item.session = undefined;
    for (const run of data.issue!.runs) run.links = [];
    item.state = "stopped";
  });
  expect(html).not.toContain("Open in Linear");
  expect(html).not.toContain("Linear session");
  expect(html).toContain("Start it again to continue.");
  expect(html).toContain("ENG-102");
  const linked = page("ENG-102", "simple", (item) => {
    item.links = [{ label: "Linear", href: "https://linear.app/acme/issue/ENG-102" }];
    item.state = "stopped";
  });
  expect(linked).toContain("Open in Linear");
  expect(linked).toContain("Restart it from its Linear session.");
  expect(linked.split('href="https://linear.app/acme/issue/ENG-102"').length).toBe(2);
});

function transcriptOf(html: string): string {
  const start = html.indexOf('<section class="issue-line-section issue-transcript"');
  return start < 0 ? "" : html.slice(start, html.indexOf("</section>", start) + 10);
}

test("Both views show matching bounded transcripts and share filter choices", () => {
  expect(transcriptOf(page("ENG-102", "simple"))).toEqual(
    transcriptOf(page("ENG-102", "detailed")),
  );
  const detailed = transcriptOf(page("ENG-102", "detailed"));
  expect(detailed).toContain("<span>Agent transcript</span>");
  expect(detailed).toContain('data-action="issue-full" data-full="true"><svg');
  expect(detailed).not.toContain("edit packages/audit/format/csv.ts");
  setTranscriptFilters(["messages", "tools"]);
  try {
    expect(transcriptOf(page("ENG-102", "detailed"))).toContain(
      "edit packages/audit/format/csv.ts",
    );
  } finally {
    setTranscriptFilters(["messages"]);
  }
  expect(page("ENG-102", "detailed")).not.toContain("Open full transcript");
});

test("full transcript hides the intro, strip and rail and links the run's transcript page", () => {
  const html = page("ENG-102", "detailed", () => {}, true);
  expect(html).toContain('data-issue-view="detailed" data-issue-full="true"');
  const transcript = transcriptOf(html);
  expect(transcript).toContain("<span>Full agent transcript</span>");
  expect(transcript).not.toContain('data-full="true"');
  expect(transcript.match(/href="\/dashboard\/runs\/r-102\/transcript"/g)?.length).toBe(1);
});

function withSession(data: Data): void {
  data.issue!.session = {
    pawsOnly: false,
    mirrorQuestions: true,
    messageItemId: data.issue!.issue.id,
    activities: [],
    questions: [],
  };
}

test("the steer form shows in both views when the session takes a message, below the transcript", () => {
  expect(page("ENG-102", "detailed")).not.toContain("data-steer");
  for (const mode of ["simple", "detailed"] as const) {
    const html = page("ENG-102", mode, (_item, data) => withSession(data));
    expect(html).toContain('data-session-message="ENG-102" data-steer');
    expect(html).toContain(">Steer the agent</label>");
    expect(html.match(/data-session-message=/g)?.length).toBe(1);
  }
  const detailed = page("ENG-102", "detailed", (_item, data) => withSession(data));
  expect(detailed.indexOf("data-steer")).toBeGreaterThan(
    detailed.indexOf("issue-transcript-heading"),
  );
  const done = page("ENG-102", "detailed", (item, data) => {
    withSession(data);
    item.state = "completed";
  });
  expect(done).not.toContain("data-steer");
  expect(done).toContain("data-session-message=");
});

test("the transcript warns when disconnected and says when there are no updates", () => {
  const disconnected = transcriptOf(
    page(
      "ENG-102",
      "detailed",
      (item) =>
        void (item.currentPhase = {
          code: "unknown",
          kind: "unknown",
          text: "No report",
        } as StatusItem["currentPhase"]),
    ),
  );
  expect(disconnected).toContain("data-transcript-disconnected");
  const empty = transcriptOf(
    page("ENG-102", "detailed", (_item, data) => {
      for (const run of data.issue!.runs) run.activity = [];
    }),
  );
  expect(empty).toContain("No agent updates yet.");
});

test("an opened output stays open across a refresh of the same snapshot", () => {
  const data = pageData(fullStatusFixture(), { view: "issues", id: "ENG-102" });
  const tool = data.issue!.runs[0]!.activity.findIndex((line) => line.kind === "tool");
  data.issue!.runs[0]!.activity[tool]!.text = "bun test\n1 fail";
  const key = `transcript:r-102:${tool}`;
  const html = (open: boolean) =>
    render({
      phase: "ready",
      error: null,
      engineUrl: null,
      ...data,
      issueViewMode: "detailed",
      closeout: { attempt: {}, open: open ? { [`section\n${key}`]: true } : {}, wrap: {} },
    }).content as string;
  setTranscriptFilters(["messages", "tools"]);
  try {
    expect(html(false)).not.toContain("1 fail");
    expect(html(true)).toContain("1 fail");
    expect(html(true)).toContain(`data-item="${key}"`);
  } finally {
    setTranscriptFilters(["messages"]);
  }
});

test("a queued item with no run yet still offers its controls, in both views", () => {
  for (const mode of ["simple", "detailed"] as const) {
    const html = page("ENG-102", mode, (item, data) => {
      item.state = "queued" as ItemState;
      data.issue!.runs = data.issue!.runs.filter((run) => run.itemId !== item.id);
    });
    expect(html).toContain('<div id="execution-controls" data-item="ENG-102"');
  }
});

test.each(["simple", "detailed"] as const)(
  "%s shows pending decisions once, even with messages filtered out",
  (mode) => {
    setTranscriptFilters(["tools"]);
    try {
      const html = page("ENG-100", mode);
      expect(transcriptOf(html)).toContain('id="issue-questions"');
      expect(html.match(/id="issue-questions"/g)).toHaveLength(1);
      expect(html).not.toContain("Review request");
      expect(html.indexOf('id="issue-questions"')).toBeLessThan(html.indexOf("Recent activity"));
    } finally {
      setTranscriptFilters(["messages"]);
    }
  },
);

test("description starts folded and the details panel closes independently across polls", () => {
  const data = pageData(fullStatusFixture(), { view: "issues", id: "ENG-102" });
  data.issue!.request = { description: "Fix <login>", acceptanceCriteria: "Sign in" };
  const show = (open: Record<string, boolean>) =>
    render({
      phase: "ready",
      error: null,
      engineUrl: null,
      ...data,
      issueViewMode: "detailed",
      closeout: { attempt: {}, open, wrap: {} },
    }).content as string;
  const initial = show({});
  expect(initial).toContain('<div id="issue-description" hidden>');
  expect(initial).toContain('<div id="issue-details">');
  expect(initial).toContain('aria-expanded="true" aria-controls="issue-details"');
  expect(initial.indexOf('id="issue-request"')).toBeLessThan(
    initial.indexOf("issue-transcript-heading"),
  );
  const changed = show({ "section\nissue-rail": false, "section\nissue-request:ENG-102": true });
  expect(changed).toContain('<div id="issue-description">');
  expect(changed).toContain("Fix &lt;login&gt;");
  expect(changed).toContain('<div id="issue-details" hidden>');
  expect(changed).toContain('aria-expanded="false" aria-controls="issue-details"');
  expect(changed).toContain("Agent transcript");
});

test("Detailed folds finished setup checks into the transcript, Simple keeps just Closeout", () => {
  function checked(_item: StatusItem, data: Data) {
    data.issue!.agentChecks = [
      {
        id: "lint",
        state: "passed",
        attempt: 1,
        startedAt: "2026-10-09T21:42:00Z",
        finishedAt: "2026-10-09T21:42:05Z",
        detail: null,
      },
    ];
  }
  const detailed = page("ENG-102", "detailed", checked);
  expect(detailed).toContain('<details class="issue-setup">');
  expect(detailed).toContain("Setup and agent checks<small>1 of 1 passed");
  expect(detailed.indexOf('class="issue-chat"')).toBeLessThan(
    detailed.indexOf('class="issue-setup"'),
  );
  expect(detailed.indexOf('class="issue-setup"')).toBeLessThan(
    detailed.indexOf('id="issue-closeout"'),
  );
  const simple = page("ENG-102", "simple", checked);
  expect(simple).not.toContain("Setup and agent checks");
  expect(simple).toContain('id="issue-closeout"');
});
